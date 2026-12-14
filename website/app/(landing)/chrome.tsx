import websitePackage from '@/package.json';
import { InstallBox } from './install-box';
import { Mark } from './mark';

// The release scripts bump website/package.json with every release.
export const VERSION = websitePackage.version;
export const REPO = 'https://github.com/Microck/canonfig';
export const FIRST_SYNC = '/docs/tutorials/first-sync/';
// The demo is a separate app under /demo/, so use a plain link.
export const DEMO = '/demo/';

export function SiteNav({ current = 'home' }: { current?: 'home' | 'changelog' }) {
  return (
    <header className="nav">
      <a className="sa-sr nav-skip" href="#main">
        Skip to content
      </a>
      <div className="nav-inner">
        <a href="/" className="nav-brand">
          <Mark size={22} />
          <span>Canonfig</span>
          <span className="nav-version sa-mono">{VERSION}</span>
        </a>
        <nav className="nav-links" aria-label="Site">
          <a className="nav-link nav-link-demo" href={DEMO}>
            Demo
          </a>
          <a className="nav-link" href="/changelog/" aria-current={current === 'changelog' ? 'page' : undefined}>
            Changelog
          </a>
          <a className="nav-link nav-link-desktop" href="/#faq">
            FAQ
          </a>
          <a className="sa-btn sa-btn-ghost nav-gh" href={REPO}>
            GitHub
          </a>
          <a className="sa-btn sa-btn-primary" href="/docs/">
            Docs
          </a>
        </nav>
      </div>
    </header>
  );
}

/**
 * The page closes on a single centered heading and the install switcher,
 * on a tinted full-bleed band above the footer.
 */
function Closing() {
  return (
    <section className="sa-grid closing" aria-labelledby="closing-title">
      <div>
        <h2 className="sa-display" id="closing-title">
          Install Canonfig.
        </h2>
        <div className="closing-install">
          <InstallBox align="center" />
        </div>
        <div className="closing-actions">
          <a className="sa-btn sa-btn-primary" href={FIRST_SYNC}>
            Sync your first two machines
          </a>
          <a className="sa-btn sa-btn-ghost" href={DEMO}>
            Try the demo
          </a>
        </div>
      </div>
    </section>
  );
}

export function SiteFooter({ showClosing = true }: { showClosing?: boolean }) {
  const groups = [
    {
      title: 'Use Canonfig',
      links: [
        { label: 'First sync', href: FIRST_SYNC },
        { label: 'Publish from the folder', href: '/docs/how-to/publish-from-the-folder/' },
        { label: 'Choose harnesses', href: '/docs/how-to/choose-harnesses/' },
        { label: 'Restore from a backup', href: '/docs/how-to/restore-from-a-backup/' },
      ],
    },
    {
      title: 'Reference',
      links: [
        { label: 'Commands', href: '/docs/reference/cli/' },
        { label: 'The ~/.canonfig/ folder', href: '/docs/reference/canonfig-folder/' },
        { label: 'Harnesses', href: '/docs/reference/harnesses/' },
        { label: 'Platform differences', href: '/docs/reference/cross-platform/' },
      ],
    },
    {
      title: 'How it works',
      links: [
        { label: 'How Canonfig works', href: '/docs/explanation/architecture/' },
        { label: 'Security', href: '/docs/reference/security/' },
        { label: 'Recover a sync', href: '/docs/how-to/recover/' },
        { label: 'Interactive demo', href: DEMO },
        { label: 'FAQ', href: '/#faq' },
      ],
    },
    {
      title: 'Project',
      links: [
        { label: 'Changelog', href: '/changelog/' },
        { label: 'RSS feed', href: '/changelog/rss.xml' },
        { label: 'GitHub', href: REPO },
        { label: 'npm package', href: 'https://www.npmjs.com/package/@microck/canonfig' },
        { label: 'MIT license', href: `${REPO}/blob/main/LICENSE` },
      ],
    },
  ];

  return (
    <footer className="foot">
      {showClosing ? <Closing /> : null}
      <div className="sa-grid">
        <div className="foot-inner">
          <div className="foot-brand">
            <span className="foot-brand-name">
              <Mark size={22} />
              Canonfig {VERSION}
            </span>
          </div>
          {groups.map((group) => (
            <nav key={group.title} aria-label={group.title}>
              <h2 className="sa-label">{group.title}</h2>
              <ul>
                {group.links.map((link) => (
                  <li key={link.label}>
                    <a href={link.href}>{link.label}</a>
                  </li>
                ))}
              </ul>
            </nav>
          ))}
        </div>
      </div>
    </footer>
  );
}
