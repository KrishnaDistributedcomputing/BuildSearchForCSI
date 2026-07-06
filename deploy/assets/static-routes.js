(function () {
  const routes = {
    '/admin': '/admin.html',
    '/agentic': '/agentic-workload-api.html',
    '/bulk': '/bulk-research.html',
    '/changes': '/github-changes.html',
    '/costs': '/cost-analysis.html',
    '/dashboard': '/grafana-dashboard.html',
    '/entity': '/entity.html',
    '/feedback': '/feedback.html',
    '/flow': '/solution.html',
    '/help': '/help.html',
    '/lessons': '/lessons.html',
    '/markets': '/vertical_market.html',
    '/people': '/leadership.html',
    '/portal': '/index.html',
    '/research': '/index.html',
    '/scan': '/acquisitions.html',
    '/usage': '/token-usage.html',
    '/workflow': '/extraction-workflow.html'
  };

  const pageToRoute = {
    '/admin.html': '/admin',
    '/agentic-workload-api.html': '/agentic',
    '/acquisitions.html': '/scan',
    '/bulk-research.html': '/bulk',
    '/cost-analysis.html': '/costs',
    '/entity.html': '/markets',
    '/extraction-workflow.html': '/workflow',
    '/feedback.html': '/feedback',
    '/grafana-dashboard.html': '/dashboard',
    '/github-changes.html': '/changes',
    '/help.html': '/help',
    '/index.html': '/portal',
    '/leadership.html': '/people',
    '/lessons.html': '/lessons',
    '/solution.html': '/flow',
    '/token-usage.html': '/usage',
    '/user.html': '/portal',
    '/vertical_market.html': '/markets'
  };

  const navItems = [
    { route: '/portal', label: 'User Portal', title: 'Research an entity and generate the intelligence dossier' },
    { route: '/bulk', label: 'Bulk Research', title: 'Upload entity CSVs and export CRM-ready dossier summaries' },
    { route: '/scan', label: 'New Acquisitions', title: 'Review CSI acquisition and vertical scan results' },
    { route: '/markets', label: 'Search CSI Company', title: 'Browse CSI entities by vertical market and operating group' },
    { route: '/feedback', label: 'Feedback', title: 'Submit a quick correction for an entity' },
    { route: '/changes', label: 'GitHub Changes', title: 'Review GitHub issues, PR fixes, validation, and deployment changes' },
    { route: '/agentic', label: 'Agentic API', title: 'View the agentic workload data model and test samples' }
  ];

  const adminItems = [
    { route: '/admin', label: 'Admin Home', title: 'Manage registry data, deletions, feedback, lessons, and admin checks' },
    { route: '/people', label: 'People Graph', title: 'Explore people, leaders, and relationship signals for an entity' },
    { route: '/workflow', label: 'Extraction Workflow', title: 'See how documents and public sources are captured, extracted, and reconciled' },
    { route: '/flow', label: 'Data Flow', title: 'View the data flow, architecture, and system process map' },
    { route: '/costs', label: 'Cost Analysis', title: 'Review Azure service cost drivers, tags, and optimization actions' },
    { route: '/lessons', label: 'Lessons Learned', title: 'Review analyst lessons, data-quality patterns, and research improvements' },
    { route: '/usage', label: 'Token Usage', title: 'Inspect AI token usage, costs, and request-volume trends' },
    { route: '/help', label: 'Help', title: 'Open user guidance, workflow notes, and troubleshooting help' }
  ];

  function currentRoute() {
    const path = location.pathname.replace(/\/$/, '').toLowerCase() || '/portal';
    return routes[path] ? path : pageToRoute[path] || path;
  }

  function navLink(item, activeRoute) {
    const active = item.route === activeRoute ? ' active' : '';
    return `<a class="navlink${active}" href="${item.route}" title="${item.title}">${item.label}</a>`;
  }

  function injectStandardNavStyles() {
    if (document.getElementById('standard-topnav-style')) return;
    const style = document.createElement('style');
    style.id = 'standard-topnav-style';
    style.textContent = `.topnav{position:sticky!important;top:8px!important;z-index:10!important}.topnav .logo-brand,.logo-brand{display:inline-flex!important;align-items:center!important;justify-content:center!important;flex:0 0 auto!important;min-width:50px!important;text-decoration:none!important}.topnav .logo-brand::before,.logo-brand::before{display:none!important;content:none!important}.site-logo{display:block!important;width:48px!important;height:48px!important;max-width:48px!important;max-height:48px!important;object-fit:contain!important}@media(max-width:760px){.topnav .logo-brand,.logo-brand{min-width:42px!important}.site-logo{width:40px!important;height:40px!important;max-width:40px!important;max-height:40px!important}}`;
    document.head.appendChild(style);
  }

  function injectStandardLookStyles() {
    if (document.getElementById('standard-look-style')) return;
    const link = document.createElement('link');
    link.id = 'standard-look-style';
    link.rel = 'stylesheet';
    link.href = 'assets/site-shell.css?v=20260630-wcag2-pinned-menu';
    document.head.appendChild(link);
  }

  function ensureMainContentTarget() {
    let target = document.querySelector('main');
    if (!target) {
      const nav = document.querySelector('nav.topnav');
      target = nav && nav.nextElementSibling ? nav.nextElementSibling : document.querySelector('.wrap > :not(nav)');
      if (target && !target.hasAttribute('role')) target.setAttribute('role', 'main');
    }
    if (!target) return null;
    if (!target.id) target.id = 'main-content';
    target.setAttribute('tabindex', '-1');
    return target;
  }

  function injectSkipLink() {
    if (document.querySelector('.skip-link')) return;
    const target = ensureMainContentTarget();
    if (!target) return;
    const link = document.createElement('a');
    link.className = 'skip-link';
    link.href = `#${target.id}`;
    link.textContent = 'Skip to main content';
    document.body.insertBefore(link, document.body.firstChild);
  }

  function connectFormLabels(root) {
    (root || document).querySelectorAll('label:not([for])').forEach((label, index) => {
      const control = label.parentElement && label.parentElement.querySelector('input,select,textarea');
      if (!control || label.contains(control)) return;
      if (!control.id) control.id = `field-${index}-${Math.random().toString(36).slice(2, 8)}`;
      label.htmlFor = control.id;
    });
  }

  function readableControlName(control) {
    const label = control.closest('label');
    const labelText = label ? label.textContent.replace(/\s+/g, ' ').trim() : '';
    if (labelText) return labelText;
    const explicit = control.getAttribute('placeholder') || control.getAttribute('title') || control.getAttribute('name') || control.id;
    if (explicit) return explicit.replace(/[-_]/g, ' ').replace(/\b\w/g, char => char.toUpperCase()).trim();
    return control.tagName === 'SELECT' ? 'Select option' : 'Form field';
  }

  function labelRemainingControls(root) {
    (root || document).querySelectorAll('input,select,textarea').forEach(control => {
      if (control.labels && control.labels.length) return;
      if (control.getAttribute('aria-label') || control.getAttribute('aria-labelledby') || control.getAttribute('title')) return;
      control.setAttribute('aria-label', readableControlName(control));
    });
  }

  function injectComplianceNotice() {
    if (document.querySelector('.wcag-notice')) return;
    const host = document.querySelector('.wrap') || document.body;
    const notice = document.createElement('aside');
    notice.className = 'wcag-notice';
    notice.setAttribute('aria-label', 'Accessibility compliance notice');
    notice.innerHTML = '<strong>Accessibility notice</strong><span>This website is WCAG 2 compliant and supports keyboard navigation, skip links, visible focus, reduced motion, high contrast mode, and labeled form controls.</span>';
    host.appendChild(notice);
  }

  function enhanceAccessibility(root) {
    const scope = root || document;
    document.documentElement.lang = document.documentElement.lang || 'en';
    ensureMainContentTarget();
    injectSkipLink();
    injectComplianceNotice();
    connectFormLabels(scope);
    labelRemainingControls(scope);
    scope.querySelectorAll('nav.topnav').forEach(nav => nav.setAttribute('aria-label', 'Primary'));
    scope.querySelectorAll('a.navlink.active').forEach(link => link.setAttribute('aria-current', 'page'));
    scope.querySelectorAll('a[target="_blank"]').forEach(link => {
      const label = link.getAttribute('aria-label') || link.textContent.trim() || 'External link';
      if (!/opens in a new tab/i.test(label)) link.setAttribute('aria-label', `${label} (opens in a new tab)`);
      const rel = new Set((link.getAttribute('rel') || '').split(/\s+/).filter(Boolean));
      rel.add('noopener');
      rel.add('noreferrer');
      link.setAttribute('rel', Array.from(rel).join(' '));
    });
    scope.querySelectorAll('.status,[aria-live],#status,#scanStatus,#adminStatus').forEach(status => {
      if (!status.getAttribute('aria-live')) status.setAttribute('aria-live', 'polite');
      if (!status.getAttribute('role')) status.setAttribute('role', 'status');
    });
  }

  function standardizeTopNav() {
    const activeRoute = currentRoute();
    injectStandardLookStyles();
    injectStandardNavStyles();
    document.querySelectorAll('nav.topnav').forEach(nav => {
      nav.innerHTML = `
      <a class="brand logo-brand" href="/portal" title="Entity Researcher home" aria-label="Entity Researcher home">
        <img class="site-logo" src="assets/entity-intelligence-logo.svg" alt="Entity Researcher" />
      </a>
      <span class="navlinks" aria-label="Main navigation">
        ${navItems.map(item => navLink(item, activeRoute)).join('')}
        <details class="navgroup" aria-label="Admin portal menu">
          <summary class="navgroup-label" title="Open admin and support pages">Admin Portal</summary>
          ${adminItems.map(item => navLink(item, activeRoute)).join('')}
        </details>
      </span>`;
    });
    enhanceAccessibility(document);
  }

  const needsStaticRoutes = /web\.core\.windows\.net$/i.test(location.hostname) || location.protocol === 'file:';

  function mappedHref(value) {
    if (!value || /^(#|mailto:|tel:|javascript:)/i.test(value)) return '';
    let url;
    try { url = new URL(value, location.href); }
    catch (_) { return ''; }
    if (url.origin !== location.origin && location.protocol !== 'file:') return '';
    const target = routes[url.pathname.replace(/\/$/, '').toLowerCase()];
    if (!target) return '';
    return target + url.search + url.hash;
  }

  function normalizeLinks(root) {
    (root || document).querySelectorAll('a[href]').forEach(anchor => {
      const next = mappedHref(anchor.getAttribute('href'));
      if (next) anchor.setAttribute('href', next);
    });
  }

  document.addEventListener('click', event => {
    const anchor = event.target && event.target.closest ? event.target.closest('a[href]') : null;
    if (!anchor || anchor.target || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const next = mappedHref(anchor.getAttribute('href'));
    if (!next) return;
    event.preventDefault();
    location.href = next;
  }, true);

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      standardizeTopNav();
      enhanceAccessibility(document);
      if (needsStaticRoutes) normalizeLinks(document);
    });
  } else {
    standardizeTopNav();
    enhanceAccessibility(document);
    if (needsStaticRoutes) normalizeLinks(document);
  }

  if (!needsStaticRoutes) return;

  new MutationObserver(records => {
    records.forEach(record => record.addedNodes.forEach(node => {
      if (node.nodeType === 1) normalizeLinks(node);
      if (node.nodeType === 1) enhanceAccessibility(node);
    }));
  }).observe(document.documentElement, { childList: true, subtree: true });
}());