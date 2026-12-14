import localFont from 'next/font/local';
import './landing.css';

// Canonfig's own faces, the ones the GUI uses (ui/src/index.css): Manrope for
// prose, Ioskeley Mono for anything a terminal would print. Licences sit next
// to the files. next/font emits them under /_next/.
const sans = localFont({
  src: './fonts/Manrope.woff2',
  weight: '200 800',
  display: 'swap',
  variable: '--cf-font-sans',
});

const mono = localFont({
  src: [
    { path: './fonts/IoskeleyMono-Regular.woff2', weight: '400' },
    { path: './fonts/IoskeleyMono-Medium.woff2', weight: '500' },
  ],
  display: 'swap',
  variable: '--cf-font-mono',
});

// Runs while the page parses, before anything paints.
// The hero's intro plays once per browser session: it marks <html> as seen,
// which page.css and hero.css read to skip the intro. sessionStorage, not
// localStorage, so a new visit gets the intro again. Without JavaScript or
// storage the intro just plays.
const INTRO_GATE = `try{var k='canonfig-intro';if(sessionStorage.getItem(k))document.documentElement.dataset.intro='seen';else sessionStorage.setItem(k,'1')}catch(e){}`;

// `.sa` scopes every landing token, so nothing here reaches /docs.
export default function LandingLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <div className={`sa ${sans.variable} ${mono.variable}`}>
      <script dangerouslySetInnerHTML={{ __html: INTRO_GATE }} />
      {children}
    </div>
  );
}
