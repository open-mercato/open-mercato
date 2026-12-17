import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { JSX, KeyboardEvent as ReactKeyboardEvent } from 'react';
import Layout from '@theme/Layout';
import Head from '@docusaurus/Head';
import Link from '@docusaurus/Link';
import useBaseUrl from '@docusaurus/useBaseUrl';
import { usePluginData } from '@docusaurus/useGlobalData';
import type { DocsCatalogData, DocsCatalogEntry } from '../plugins/docsCatalogPlugin';

type SpotlightItem = {
  id: string;
  title: string;
  to: string;
  image: string;
  alt: string;
};

type TaxonomyCard = {
  icon: 'modules' | 'automation' | 'access' | 'crm' | 'builder' | 'market';
  title: string;
  links: Array<{
    label: string;
    to: string;
    external?: boolean;
  }>;
};

type TaxonomyPanel = {
  id: string;
  label: string;
  cards: TaxonomyCard[];
};

type StarterGuide = {
  id: string;
  title: string;
  summary: string;
  to: string;
};

const spotlightItems: SpotlightItem[] = [
  {
    id: 'crm',
    title: 'Track deals in the CRM',
    to: '/user-guide/customers/deals',
    image: '/img/docs/om-docs-spotlight-kanban.webp',
    alt: 'Deals on the CRM Kanban board, grouped by sales stage with values and win probabilities.',
  },
  {
    id: 'workflows',
    title: 'Build an approval workflow',
    to: '/user-guide/workflows/creating-workflows',
    image: '/img/docs/om-docs-spotlight-workflows.webp',
    alt: 'Sales order workflow with approval and rejection paths branching from a pending decision.',
  },
  {
    id: 'role-access',
    title: 'Grant permissions to a role',
    to: '/user-guide/users-and-roles#manage-role-catalogs',
    image: '/img/docs/om-docs-spotlight-role-access.webp',
    alt: 'Role permissions with dashboard viewing and customization enabled.',
  },
  {
    id: 'request-review',
    title: 'Auto-approve small requests',
    to: '/user-guide/workflows/transitions#example-multi-path-approval-workflow',
    image: '/img/docs/om-docs-spotlight-request-review.svg',
    alt: 'Requests up to $1,000 are auto-approved. Larger amounts go to a manager or director for review.',
  },
];

const taxonomyPanels: TaxonomyPanel[] = [
  {
    id: 'odx-capabilities',
    label: 'Capabilities',
    cards: [
      {
        icon: 'modules',
        title: 'Application development',
        links: [
          { label: 'How Open Mercato stores business data →', to: '/framework/database/entities' },
          { label: 'Extend a module →', to: '/customization/create-first-module' },
          { label: 'Build a CRUD API →', to: '/framework/api/crud-factory' },
        ],
      },
      {
        icon: 'automation',
        title: 'Automation and AI',
        links: [
          { label: 'Commands, events and workflows →', to: '/framework/events/overview' },
          { label: 'Explore AI agents →', to: '/framework/ai-assistant/agents' },
          { label: 'Connect an MCP client →', to: '/framework/ai-assistant/mcp' },
        ],
      },
      {
        icon: 'access',
        title: 'Access and infrastructure',
        links: [
          { label: 'Configure role permissions →', to: '/framework/rbac/overview' },
          { label: 'Encrypt tenant data →', to: '/architecture/data-encryption' },
          { label: 'Run queues and workers →', to: '/framework/events/queue-workers' },
        ],
      },
    ],
  },
  {
    id: 'odx-products',
    label: 'Products',
    cards: [
      {
        icon: 'crm',
        title: 'CRM',
        links: [
          { label: 'Manage companies →', to: '/user-guide/customers/companies' },
          { label: 'Find people and contacts →', to: '/user-guide/customers/people' },
          { label: 'Track deals →', to: '/user-guide/customers/deals' },
        ],
      },
      {
        icon: 'builder',
        title: 'Workflow builder',
        links: [
          { label: 'Create a workflow →', to: '/user-guide/workflows/creating-workflows' },
          { label: 'Add a human task →', to: '/user-guide/workflows/user-tasks' },
          { label: 'Monitor a run →', to: '/user-guide/workflows/monitoring' },
        ],
      },
      {
        icon: 'market',
        title: 'Module marketplace',
        links: [
          { label: 'Browse available modules →', to: 'https://modules.openmercato.com/', external: true },
          { label: 'Add a module to your app →', to: '/cli/module-add' },
          { label: 'Publish a custom module →', to: '/framework/modules/publishing-custom-modules' },
        ],
      },
    ],
  },
];

const starterGuides: StarterGuide[] = [
  {
    id: 'framework-modules-overview',
    title: 'What a module owns',
    summary:
      'See how a module owns records, operations and screens, how the app discovers it, and how neighboring modules cooperate.',
    to: '/framework/modules/overview',
  },
  {
    id: 'customization-standalone-app',
    title: 'Run your first Open Mercato app',
    summary:
      'Create a local Open Mercato app with the released starter, bring its services online and sign in to the back office.',
    to: '/customization/standalone-app',
  },
  {
    id: 'framework-database-entities',
    title: 'How Open Mercato stores business data',
    summary:
      'Follow a business record into PostgreSQL. Learn how entities, references and tenant scope fit together, and when to add a custom field.',
    to: '/framework/database/entities',
  },
  {
    id: 'customization-create-first-module',
    title: 'Add a page from your own module',
    summary:
      'Register an app-owned module, give it a feature permission and expose a new backend page through the Open Mercato module registry.',
    to: '/customization/create-first-module',
  },
  {
    id: 'framework-events-overview',
    title: 'Commands, events and workflows',
    summary:
      'Follow an order from a command to an event, then into a workflow that waits for an operator to review it.',
    to: '/framework/events/overview',
  },
  {
    id: 'framework-rbac-overview',
    title: 'Give a role access to the right records',
    summary:
      'See how tenant scope, organization visibility and feature permissions work together across modules and APIs.',
    to: '/framework/rbac/overview',
  },
  {
    id: 'framework-ai-assistant-playground',
    title: 'Run an agent in Playground',
    summary:
      'Test a focused AI agent on live tenant data, inspect its tool loop and follow proposed mutations into approval.',
    to: '/framework/ai-assistant/playground',
  },
  {
    id: 'user-guide-overview',
    title: 'Tour the back office',
    summary:
      'Find your way around the admin console, navigation, global search and everyday operational workspaces.',
    to: '/user-guide/overview',
  },
  {
    id: 'api-overview',
    title: 'Make your first API request',
    summary:
      'Authenticate with an API key, respect tenant and organization scope, and explore auto-discovered module endpoints.',
    to: '/api/overview',
  },
];

function normalizeSearchValue(value: string): string {
  return value
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '');
}

type SearchableEntry = {
  title: string;
  group: string;
  description: string;
  url: string;
  titleKey: string;
  searchKey: string;
};

export default function Home(): JSX.Element {
  const catalogData = usePluginData('open-mercato-docs-catalog') as DocsCatalogData | undefined;
  const sections = catalogData?.sections ?? [];
  const catalogEntries = catalogData?.entries ?? [];
  const totalCount = catalogData?.totalCount ?? catalogEntries.length;

  const [query, setQuery] = useState('');
  const [activePanelIndex, setActivePanelIndex] = useState(0);
  const [archiveOpen, setArchiveOpen] = useState(false);

  const searchInputRef = useRef<HTMLInputElement>(null);
  const archiveRef = useRef<HTMLDetailsElement>(null);
  const panelButtonRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const logoDarkSrc = useBaseUrl('/img/docs/open-mercato-logo-dark.svg');
  const logoLightSrc = useBaseUrl('/img/docs/open-mercato-logo-light.svg');
  const releasePosterSrc = useBaseUrl('/img/docs/om-docs-release-package.webp');
  const automationPosterSrc = useBaseUrl('/img/docs/om-docs-automation-gloss.webp');

  const spotlightUrls = useMemo(
    () =>
      spotlightItems.map((item) => ({
        ...item,
        imageSrc: item.image,
      })),
    [],
  );

  const searchableEntries = useMemo<SearchableEntry[]>(() => {
    const mapByUrl = new Map<string, SearchableEntry>();

    for (const guide of starterGuides) {
      mapByUrl.set(guide.to, {
        title: guide.title,
        group: 'Guides',
        description: guide.summary,
        url: guide.to,
        titleKey: normalizeSearchValue(guide.title),
        searchKey: normalizeSearchValue(
          `${guide.title} ${guide.summary} Guides ${guide.id.replace(/[-/]/g, ' ')}`,
        ),
      });
    }

    for (const entry of catalogEntries as DocsCatalogEntry[]) {
      if (mapByUrl.has(entry.path)) {
        continue;
      }
      mapByUrl.set(entry.path, {
        title: entry.title,
        group: entry.section,
        description: entry.description,
        url: entry.path,
        titleKey: normalizeSearchValue(entry.title),
        searchKey: normalizeSearchValue(
          `${entry.title} ${entry.description} ${entry.section} ${entry.id.replace(/[-/]/g, ' ')}`,
        ),
      });
    }

    return Array.from(mapByUrl.values());
  }, [catalogEntries]);

  const trimmedQuery = query.trim();
  const fullTextSearchUrl = trimmedQuery
    ? `/search?${new URLSearchParams({ q: trimmedQuery })}`
    : '/search';
  const normalizedQuery = normalizeSearchValue(trimmedQuery);
  const searchTerms = useMemo(
    () => normalizedQuery.split(/\s+/).filter(Boolean),
    [normalizedQuery],
  );
  const isFiltering = searchTerms.length > 0;

  const matchingEntries = useMemo(() => {
    if (!isFiltering) {
      return [];
    }

    const scoreRow = (row: SearchableEntry): number =>
      Number(row.titleKey === normalizedQuery) * 3 +
      Number(row.titleKey.includes(normalizedQuery)) * 2 +
      searchTerms.filter((term) => row.titleKey.includes(term)).length;

    return searchableEntries
      .filter((row) => searchTerms.every((term) => row.searchKey.includes(term)))
      .sort((first, second) => scoreRow(second) - scoreRow(first));
  }, [isFiltering, normalizedQuery, searchTerms, searchableEntries]);

  const syncQueryToUrl = (nextValue: string): void => {
    if (typeof window === 'undefined') {
      return;
    }
    const url = new URL(window.location.href);
    const cleaned = nextValue.trim();
    if (cleaned) {
      url.searchParams.set('q', cleaned);
    } else {
      url.searchParams.delete('q');
    }
    window.history.replaceState(null, '', url.toString());
  };

  useEffect(() => {
    if (typeof window === 'undefined') {
      return undefined;
    }

    const syncFromUrl = (): void => {
      const initialQuery = new URLSearchParams(window.location.search).get('q') ?? '';
      setQuery(initialQuery);
    };

    const openAnchorTarget = (): void => {
      const hashId = window.location.hash.slice(1);
      if (!hashId) {
        return;
      }
      if (hashId === 'odx-archive') {
        setArchiveOpen(true);
        return;
      }
      const target = document.getElementById(hashId);
      if (target && archiveRef.current?.contains(target)) {
        setArchiveOpen(true);
        requestAnimationFrame(() => target.scrollIntoView());
      }
    };

    const handleKeyDown = (event: KeyboardEvent): void => {
      const inputElement = searchInputRef.current;
      if (!inputElement) {
        return;
      }
      if (event.key === 'Escape' && event.target === inputElement) {
        setQuery('');
        syncQueryToUrl('');
        inputElement.blur();
        return;
      }
      const targetElement = event.target instanceof Element ? event.target : null;
      const isTyping = Boolean(
        targetElement?.closest('input,textarea,select,[contenteditable="true"]'),
      );
      const isCommandShortcut =
        (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k';
      const isSlashShortcut =
        !isTyping && !event.altKey && !event.metaKey && !event.ctrlKey && event.key === '/';

      if (isCommandShortcut || isSlashShortcut) {
        event.preventDefault();
        inputElement.focus();
        inputElement.select();
      }
    };

    syncFromUrl();
    openAnchorTarget();
    window.addEventListener('popstate', syncFromUrl);
    window.addEventListener('hashchange', openAnchorTarget);
    document.addEventListener('keydown', handleKeyDown);

    return () => {
      window.removeEventListener('popstate', syncFromUrl);
      window.removeEventListener('hashchange', openAnchorTarget);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, []);

  const handleQueryChange = (nextValue: string): void => {
    setQuery(nextValue);
    syncQueryToUrl(nextValue);
  };

  const handleBarAnchorClick = (hashTarget: '#odx-taxonomy' | '#odx-archive'): void => {
    if (query) {
      handleQueryChange('');
    }
    if (hashTarget === '#odx-archive') {
      setArchiveOpen(true);
    }
  };

  const handleTaxonomyKeyDown = (
    event: ReactKeyboardEvent<HTMLButtonElement>,
    index: number,
  ): void => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) {
      return;
    }
    event.preventDefault();
    const totalPanels = taxonomyPanels.length;
    const nextIndex =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? totalPanels - 1
          : (totalPanels + index + (event.key === 'ArrowRight' ? 1 : -1)) % totalPanels;
    setActivePanelIndex(nextIndex);
    panelButtonRefs.current[nextIndex]?.focus();
  };

  return (
    <Layout noFooter wrapperClassName="odx-landing-wrapper">
      <Head>
        <title>Open Mercato Docs | Guides and reference</title>
        <meta
          name="description"
          content="Run your first Open Mercato app, build a module, automate a workflow and use Agent Orchestrator. Browse the framework, API, CLI and operator guides."
        />
      </Head>

      <main id="odx-index">
        <div id="odx-nav-wrap">
          <header id="odx-mast">
            <div id="odx-brand">
              <a href="https://www.openmercato.com" aria-label="Open Mercato homepage">
                <img
                  src={logoDarkSrc}
                  alt="Open Mercato"
                  className="omd-logo-img omd-logo-img--light"
                  width={143}
                  height={36}
                />
                <img
                  src={logoLightSrc}
                  alt="Open Mercato"
                  className="omd-logo-img omd-logo-img--dark"
                  width={143}
                  height={36}
                />
              </a>
              <span aria-hidden="true">/</span>
              <Link to="/" aria-current="page">
                Docs
              </Link>
            </div>

            <div id="odx-finder">
              <form
                role="search"
                aria-label="Search documentation"
                onSubmit={(event) => {
                  event.preventDefault();
                  syncQueryToUrl(query);
                }}
              >
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.7"
                  aria-hidden="true"
                >
                  <circle cx="10.6" cy="10.6" r="6.7" />
                  <path d="m15.6 15.6 5 5" />
                </svg>
                <input
                  ref={searchInputRef}
                  type="search"
                  id="odx-search"
                  name="q"
                  aria-label="Search documentation"
                  placeholder="Search guides, APIs and commands"
                  autoComplete="off"
                  value={query}
                  onChange={(event) => handleQueryChange(event.target.value)}
                />
                <button
                  type="button"
                  hidden={!isFiltering}
                  onClick={() => {
                    handleQueryChange('');
                    searchInputRef.current?.focus();
                  }}
                >
                  Clear
                </button>
                <kbd aria-hidden="true" hidden={isFiltering}>
                  /
                </kbd>
              </form>
            </div>

            <Link to="/api/overview">API reference ↗</Link>
          </header>

          <nav id="odx-bar" aria-label="Documentation navigation">
            <Link to="/introduction/overview">Introduction</Link>
            <Link to="/installation">Getting started</Link>
            <Link to="/architecture/system-overview">Architecture</Link>
            <a
              href="#odx-taxonomy"
              onClick={() => handleBarAnchorClick('#odx-taxonomy')}
            >
              Capabilities and products
            </a>
            <a
              href="#odx-archive"
              onClick={() => handleBarAnchorClick('#odx-archive')}
            >
              All documentation
            </a>
          </nav>
        </div>

        <section id="odx-results" aria-labelledby="odx-results-title" hidden={!isFiltering}>
          <h2 id="odx-results-title">Search results</h2>
          <p role="status" aria-live="polite">
            {isFiltering
              ? matchingEntries.length > 0
                ? `${matchingEntries.length} ${matchingEntries.length === 1 ? 'page' : 'pages'} for “${trimmedQuery}”.`
                : `No catalog entries match “${trimmedQuery}”.`
              : ''}
          </p>
          <Link className="odx-full-text-search" to={fullTextSearchUrl}>
            Search article contents
          </Link>
          <ul>
            {matchingEntries.map((row) => (
              <li key={row.url}>
                <Link to={row.url}>
                  <small>{row.group}</small>
                  <strong>{row.title}</strong>
                  {row.description ? <span>{row.description}</span> : null}
                </Link>
              </li>
            ))}
          </ul>
        </section>

        <section id="odx-features" hidden={isFiltering}>
          <div id="odx-explore-title">
            <h1>Explore Open Mercato</h1>
            <Link to="/introduction/overview">New here? Start with the overview →</Link>
          </div>

          <div id="odx-posters">
            <a
              aria-label="What’s new in Open Mercato (GitHub releases)"
              data-poster="cover-releases"
              href="https://github.com/open-mercato/open-mercato/releases"
              target="_blank"
              rel="noopener noreferrer"
            >
              <div>
                <h2>What’s new in Open Mercato</h2>
              </div>
              <img
                src={releasePosterSrc}
                loading="lazy"
                alt="A finished lime package with a checkmark lifts out of an open carton."
              />
            </a>

            <Link
              aria-label="Build AI agents and automations"
              data-poster="cover-orchestrator"
              to="/framework/ai-assistant/overview"
            >
              <div>
                <h2>Build AI agents and automations</h2>
              </div>
              <img
                src={automationPosterSrc}
                loading="lazy"
                alt="A trigger starts an AI agent, which branches to a messaging tool and a database."
              />
            </Link>
          </div>
        </section>

        <section id="odx-spotlights" hidden={isFiltering}>
          <h2>Product spotlight</h2>
          <div>
            {spotlightUrls.map((item) => (
              <Link key={item.id} to={item.to} data-spot={item.id}>
                <img src={item.imageSrc} loading="lazy" alt={item.alt} />
                <span>{item.title}</span>
              </Link>
            ))}
          </div>
        </section>

        <section id="odx-taxonomy" data-switched="" hidden={isFiltering}>
          <div id="odx-taxhead">
            <h2>Capabilities and products</h2>
            <div id="odx-view" role="group" aria-label="Browse by capability or product">
              {taxonomyPanels.map((panel, index) => (
                <button
                  key={panel.id}
                  ref={(node) => {
                    panelButtonRefs.current[index] = node;
                  }}
                  type="button"
                  aria-controls={panel.id}
                  aria-pressed={activePanelIndex === index}
                  onClick={() => setActivePanelIndex(index)}
                  onKeyDown={(event) => handleTaxonomyKeyDown(event, index)}
                >
                  {panel.label}
                </button>
              ))}
            </div>
          </div>

          {taxonomyPanels.map((panel, index) => (
            <section
              key={panel.id}
              id={panel.id}
              data-category-panel={panel.label}
              hidden={activePanelIndex !== index}
            >
              <h3>{panel.label}</h3>
              <div>
                {panel.cards.map((card) => (
                  <article key={card.title} data-icon={card.icon}>
                    <h4>{card.title}</h4>
                    <ul role="list">
                      {card.links.map((link) => (
                        <li key={link.label}>
                          {link.external ? (
                            <a href={link.to} target="_blank" rel="noopener noreferrer">
                              {link.label}
                            </a>
                          ) : (
                            <Link to={link.to}>{link.label}</Link>
                          )}
                        </li>
                      ))}
                    </ul>
                  </article>
                ))}
              </div>
            </section>
          ))}
        </section>

        <details
          id="odx-archive"
          ref={archiveRef}
          open={archiveOpen}
          hidden={isFiltering}
          onToggle={(event) => {
            setArchiveOpen(event.currentTarget.open);
          }}
        >
          <summary>
            All documentation <span>{totalCount} pages</span>
          </summary>

          <section id="odx-guides">
            <h2>Start with a guide</h2>
            <div>
              {starterGuides.map((guide) => (
                <Link
                  key={guide.id}
                  to={guide.to}
                  data-doc={guide.id}
                  data-summary={guide.summary}
                >
                  <strong>{guide.title}</strong>
                  <span>{guide.summary}</span>
                </Link>
              ))}
            </div>
          </section>

          <div id="odx-directory">
            <nav id="odx-topics" aria-label="Documentation topics">
              <h2>Topics</h2>
              {sections.map((section) => (
                <a key={section.id} href={`#${section.id}`}>
                  {section.title}
                </a>
              ))}
            </nav>

            <section id="odx-reference">
              <h2>Reference</h2>
              {sections.map((section) => (
                <section key={section.id} id={section.id} data-topic={section.title}>
                  <h3>{section.title}</h3>
                  <ul role="list">
                    {section.entries.map((entry) => (
                      <li key={entry.id}>
                        <Link
                          to={entry.path}
                          data-doc={entry.id}
                          data-summary={entry.description}
                        >
                          {entry.title}
                        </Link>
                      </li>
                    ))}
                  </ul>
                </section>
              ))}
            </section>
          </div>
        </details>
      </main>
    </Layout>
  );
}
