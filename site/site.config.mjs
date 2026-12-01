// What the site publishes and where. Facts (version, descriptions, tables, release notes) are not here:
// they are read from the repository at build time.

export default {
  name: 'Manifold',
  repoUrl: 'https://github.com/zbest1000/manifold',
  branch: 'main',
  // Overridden in the Pages workflow by the configure-pages output.
  siteUrl: 'https://zbest1000.github.io/manifold/',

  // Wiki pages come from docs/wiki/*.md in the order and groups of docs/wiki/_Sidebar.md.
  // Home.md is /docs/; every other page is /docs/<file name in lower case>/.
  wikiDir: 'docs/wiki',

  // Repository documents published next to the wiki pages. A sidebar link to one of them on GitHub
  // (e.g. .../blob/main/ARCHITECTURE.md) is shown as the site page instead.
  documents: [
    { source: 'ARCHITECTURE.md', slug: 'architecture', label: 'Architecture' },
    { source: 'SECURITY.md', slug: 'security', label: 'Security policy' },
    { source: 'DOCKER.md', slug: 'docker', label: 'Docker stack' },
    { source: 'CHANGELOG.md', slug: 'changelog', label: 'Changelog' },
    { source: 'docs/KNOWN-ISSUES.md', slug: 'known-issues', label: 'Known issues' },
    { source: 'docs/RELEASING.md', slug: 'releasing', label: 'Releasing' },
    { source: 'docs/design/driver-contract.md', slug: 'driver-contract', label: 'Driver contract' },
    { source: 'docs/design/ui-design-system.md', slug: 'ui-design-system', label: 'UI design system' },
  ],
  // Group for the documents above that _Sidebar.md does not list.
  documentsGroup: 'Project',
  // One page per docs/releases/vX.Y.Z.md, newest first, under /docs/releases/<version>/.
  releasesDir: 'docs/releases',
  releasesGroup: 'Release notes',

  // README sections reused on the landing page: <!-- site:NAME:start --> ... <!-- site:NAME:end -->.
  readmeSections: ['description', 'what-you-can-do', 'screenshots', 'how-it-works', 'quick-start', 'connects-to', 'security', 'mcp'],

  // Build checks.
  maxHtmlBytes: 1_000_000,
};
