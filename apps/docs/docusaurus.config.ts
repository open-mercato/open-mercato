import type { PrismTheme } from 'prism-react-renderer';
import type { Config } from '@docusaurus/types';
import docsCatalogPlugin from './src/plugins/docsCatalogPlugin';

const editorialCodeTheme: PrismTheme = {
  plain: {
    color: '#edf3df',
    backgroundColor: '#232620',
  },
  styles: [
    {
      types: ['comment', 'prolog', 'doctype', 'cdata'],
      style: { color: '#8f9987', fontStyle: 'italic' },
    },
    {
      types: ['punctuation', 'operator'],
      style: { color: '#b7c0ae' },
    },
    {
      types: ['property', 'tag', 'boolean', 'number', 'constant', 'symbol'],
      style: { color: '#e4fb96' },
    },
    {
      types: ['selector', 'attr-name', 'string', 'char', 'builtin', 'inserted'],
      style: { color: '#c4e89a' },
    },
    {
      types: ['keyword', 'atrule', 'attr-value'],
      style: { color: '#d7c8ff' },
    },
    {
      types: ['function', 'class-name'],
      style: { color: '#f3f7ed' },
    },
    {
      types: ['regex', 'important', 'variable'],
      style: { color: '#f2d08b' },
    },
    {
      types: ['deleted'],
      style: { color: '#f29e9e' },
    },
  ],
};

const config: Config = {
  title: 'Open Mercato Docs',
  tagline: 'Run your first Open Mercato app, build a module, automate a workflow and use Agent Orchestrator.',
  favicon: 'img/favicon.png',
  url: 'https://docs.openmercato.com',
  baseUrl: '/',
  organizationName: 'open-mercato',
  projectName: 'documentation',
  onBrokenLinks: 'throw',
  headTags: [
    {
      tagName: 'link',
      attributes: {
        rel: 'apple-touch-icon',
        href: '/img/webclip.png',
      },
    },
    {
      tagName: 'link',
      attributes: {
        rel: 'preconnect',
        href: 'https://fonts.googleapis.com',
      },
    },
    {
      tagName: 'link',
      attributes: {
        rel: 'preconnect',
        href: 'https://fonts.gstatic.com',
        crossorigin: 'anonymous',
      },
    },
    {
      tagName: 'link',
      attributes: {
        rel: 'stylesheet',
        href: 'https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap',
      },
    },
  ],
  i18n: {
    defaultLocale: 'en',
    locales: ['en'],
  },
  markdown: {
    mermaid: true,
    hooks: {
      onBrokenMarkdownLinks: 'warn',
    },
  },
  themes: ['@docusaurus/theme-mermaid'],
  plugins: [
    docsCatalogPlugin,
    [
      '@easyops-cn/docusaurus-search-local',
      {
        hashed: true,
        language: ['en'],
        indexDocs: true,
        indexBlog: false,
        docsRouteBasePath: '/',
        searchBarShortcutHint: true,
        searchBarPosition: 'right',
        explicitSearchResultPath: true,
      },
    ],
    function disableModuleConcatenationPlugin() {
      return {
        name: 'disable-module-concatenation',
        configureWebpack() {
          return {
            optimization: {
              concatenateModules: false,
            },
          };
        },
      };
    },
  ],
  presets: [
    [
      'classic',
      {
        docs: {
          sidebarPath: require.resolve('./sidebars.ts'),
          routeBasePath: '/',
          editUrl: 'https://github.com/open-mercato/open-mercato/tree/main/apps/docs',
          showLastUpdateAuthor: true,
          showLastUpdateTime: true,
        },
        blog: false,
        theme: {
          customCss: require.resolve('./src/css/custom.css'),
        },
      },
    ],
  ],
  themeConfig: {
    image: 'img/open-mercato-homepage.jpg',
    colorMode: {
      defaultMode: 'light',
      disableSwitch: true,
      respectPrefersColorScheme: false,
    },
    navbar: {
      title: 'Docs',
      logo: {
        alt: 'Open Mercato',
        src: 'img/docs/open-mercato-logo-dark.svg',
        srcDark: 'img/docs/open-mercato-logo-light.svg',
        href: '/',
      },
      items: [
        {
          type: 'search',
          position: 'right',
        },
        {
          type: 'doc',
          docId: 'api/overview',
          label: 'API reference',
          position: 'right',
        },
      ],
    },
    prism: {
      theme: editorialCodeTheme,
      darkTheme: editorialCodeTheme,
    },
  },
};

export default config;
