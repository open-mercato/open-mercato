import fs from 'node:fs';
import path from 'node:path';
import type { LoadContext, Plugin } from '@docusaurus/types';
import type { SidebarConfig, SidebarItemConfig } from '@docusaurus/plugin-content-docs/src/sidebars/types';
import sidebars from '../../sidebars';

export type DocsCatalogEntry = {
  id: string;
  title: string;
  description: string;
  path: string;
  section: string;
  sectionId: string;
};

export type DocsCatalogSection = {
  id: string;
  title: string;
  entries: DocsCatalogEntry[];
};

export type DocsCatalogData = {
  totalCount: number;
  sections: DocsCatalogSection[];
  entries: DocsCatalogEntry[];
};

type ParsedDocMeta = {
  id: string;
  title: string;
  description: string;
  path: string;
};

function stripQuotes(rawValue: string): string {
  const trimmed = rawValue.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\'/g, "'");
  }
  return trimmed;
}

function humanizeDocId(docId: string): string {
  const leaf = docId.split('/').pop() ?? docId;
  return leaf
    .split('-')
    .filter(Boolean)
    .map((segment) => segment.charAt(0).toUpperCase() + segment.slice(1))
    .join(' ');
}

function parseFrontmatterAndHeading(content: string): {
  title?: string;
  sidebarLabel?: string;
  description?: string;
  slug?: string;
} {
  const result: {
    title?: string;
    sidebarLabel?: string;
    description?: string;
    slug?: string;
  } = {};

  let body = content;
  const frontmatterMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (frontmatterMatch) {
    const frontmatter = frontmatterMatch[1];
    body = content.slice(frontmatterMatch[0].length);
    const lines = frontmatter.split(/\r?\n/);

    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      const fieldMatch = line.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
      if (!fieldMatch) {
        continue;
      }
      const key = fieldMatch[1];
      let value = fieldMatch[2].trim();

      if (value === '>' || value === '|' || value === '>-' || value === '|-') {
        const blockLines: string[] = [];
        while (index + 1 < lines.length && /^\s+/.test(lines[index + 1])) {
          index += 1;
          blockLines.push(lines[index].trim());
        }
        value = blockLines.join(' ');
      } else {
        value = stripQuotes(value);
      }

      if (key === 'title' && value) result.title = value;
      if (key === 'sidebar_label' && value) result.sidebarLabel = value;
      if (key === 'description' && value) result.description = value;
      if (key === 'slug' && value) result.slug = value;
    }
  }

  if (!result.title) {
    const headingMatch = body.match(/^#\s+(.+)$/m);
    if (headingMatch) {
      result.title = headingMatch[1].trim();
    }
  }

  return result;
}

function buildDocUrl(docId: string, customSlug?: string): string {
  if (customSlug) {
    if (customSlug.startsWith('/')) {
      return customSlug === '/' ? '/' : customSlug.replace(/\/+$/, '');
    }
    const dir = path.posix.dirname(docId);
    const joined = dir === '.' ? customSlug : `${dir}/${customSlug}`;
    return `/${joined.replace(/^\/+|\/+$/g, '')}`;
  }

  if (docId === 'index') {
    return '/';
  }
  if (docId.endsWith('/index')) {
    return `/${docId.slice(0, -'/index'.length)}`;
  }
  return `/${docId}`;
}

function scanDocsDirectory(docsDir: string, relativeBase = ''): Map<string, ParsedDocMeta> {
  const catalog = new Map<string, ParsedDocMeta>();
  const dirEntries = fs.readdirSync(docsDir, { withFileTypes: true });

  for (const dirEntry of dirEntries) {
    const fullPath = path.join(docsDir, dirEntry.name);
    const relPath = relativeBase ? `${relativeBase}/${dirEntry.name}` : dirEntry.name;

    if (dirEntry.isDirectory()) {
      const nested = scanDocsDirectory(fullPath, relPath);
      for (const [nestedId, nestedMeta] of nested) {
        catalog.set(nestedId, nestedMeta);
      }
      continue;
    }

    if (!/\.(md|mdx)$/i.test(dirEntry.name)) {
      continue;
    }

    const docId = relPath.replace(/\.(md|mdx)$/i, '');
    const rawContent = fs.readFileSync(fullPath, 'utf8');
    const parsed = parseFrontmatterAndHeading(rawContent);
    const title = parsed.title || parsed.sidebarLabel || humanizeDocId(docId);

    catalog.set(docId, {
      id: docId,
      title,
      description: parsed.description ?? '',
      path: buildDocUrl(docId, parsed.slug),
    });
  }

  return catalog;
}

function slugifySectionId(label: string): string {
  return `odx-${label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')}`;
}

function collectSidebarDocIds(item: SidebarItemConfig, collected: string[]): void {
  if (typeof item === 'string') {
    collected.push(item);
    return;
  }

  if (item.type === 'doc' || item.type === 'ref') {
    collected.push(item.id);
    return;
  }

  if (item.type === 'category') {
    if (item.link && item.link.type === 'doc') {
      collected.push(item.link.id);
    }
    const children = Array.isArray(item.items) ? item.items : [];
    for (const child of children) {
      collectSidebarDocIds(child, collected);
    }
  }
}

function inferFallbackSection(docId: string): string {
  const prefix = docId.split('/')[0] ?? '';
  const mapping: Record<string, string> = {
    introduction: 'Introduction',
    installation: 'Installation',
    deployment: 'Deployment',
    'user-guide': 'User Guide',
    architecture: 'Architecture',
    enterprise: 'Enterprise Edition',
    api: 'REST API',
    cli: 'CLI',
    customization: 'Customization Tutorials',
    framework: 'Framework Reference',
    tutorials: 'Hands-on Tutorials',
    appendix: 'Appendix',
  };
  return mapping[prefix] ?? 'Framework Reference';
}

export default function docsCatalogPlugin(context: LoadContext): Plugin<DocsCatalogData> {
  return {
    name: 'open-mercato-docs-catalog',
    async loadContent() {
      const docsDir = path.join(context.siteDir, 'docs');
      const allDocs = scanDocsDirectory(docsDir);
      const sidebarItems: SidebarConfig = Array.isArray(sidebars.docs) ? sidebars.docs : [];

      const sectionsByTitle = new Map<string, DocsCatalogSection>();
      const seenDocIds = new Set<string>();

      const ensureSection = (title: string): DocsCatalogSection => {
        const existing = sectionsByTitle.get(title);
        if (existing) {
          return existing;
        }
        const created: DocsCatalogSection = {
          id: slugifySectionId(title),
          title,
          entries: [],
        };
        sectionsByTitle.set(title, created);
        return created;
      };

      for (const topItem of sidebarItems) {
        if (typeof topItem === 'object' && topItem.type === 'category') {
          const section = ensureSection(topItem.label);
          const docIds: string[] = [];
          collectSidebarDocIds(topItem, docIds);

          for (const docId of docIds) {
            if (seenDocIds.has(docId)) {
              continue;
            }
            const meta = allDocs.get(docId);
            if (!meta) {
              continue;
            }
            seenDocIds.add(docId);
            section.entries.push({
              id: meta.id,
              title: meta.title,
              description: meta.description,
              path: meta.path,
              section: section.title,
              sectionId: section.id,
            });
          }
        }
      }

      for (const [docId, meta] of allDocs) {
        if (seenDocIds.has(docId)) {
          continue;
        }
        const sectionTitle = inferFallbackSection(docId);
        const section = ensureSection(sectionTitle);
        seenDocIds.add(docId);
        section.entries.push({
          id: meta.id,
          title: meta.title,
          description: meta.description,
          path: meta.path,
          section: section.title,
          sectionId: section.id,
        });
      }

      const sections = Array.from(sectionsByTitle.values()).filter(
        (section) => section.entries.length > 0,
      );
      const entries = sections.flatMap((section) => section.entries);

      return {
        totalCount: entries.length,
        sections,
        entries,
      };
    },
    async contentLoaded({ content, actions }) {
      actions.setGlobalData(content);
    },
  };
}
