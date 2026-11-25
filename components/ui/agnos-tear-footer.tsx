import { useId, useState } from 'react';

type MarkProps = {
  className?: string;
};

function AgnosMark({ className }: MarkProps) {
  return (
    <svg className={className} viewBox="0 0 34 34" aria-hidden="true" focusable="false">
      <rect className="agnos-tear-footer__mark-bg" width="34" height="34" rx="9" />
      <path className="agnos-tear-footer__mark-line" d="M10 12l5 5-5 5M18 22h7" />
    </svg>
  );
}

function GitHubMark() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d="M12 2.8a9.3 9.3 0 0 0-2.9 18.1c.5.1.6-.2.6-.5v-1.7c-2.6.6-3.1-1.1-3.1-1.1-.4-1.1-1-1.4-1-1.4-.9-.6.1-.6.1-.6.9.1 1.4 1 1.4 1 .8 1.4 2.2 1 2.7.8.1-.6.3-1 .6-1.2-2.1-.2-4.2-1-4.2-4.6 0-1 .4-1.8 1-2.5-.1-.2-.4-1.2.1-2.5 0 0 .8-.3 2.6 1a8.8 8.8 0 0 1 4.6 0c1.8-1.2 2.6-1 2.6-1 .5 1.3.2 2.3.1 2.5.6.7 1 1.5 1 2.5 0 3.6-2.2 4.4-4.2 4.6.3.3.6.8.6 1.6v2.4c0 .3.2.6.7.5A9.3 9.3 0 0 0 12 2.8z" />
    </svg>
  );
}

function Pushpin({ id }: { id: string }) {
  return (
    <svg viewBox="0 0 100 190" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id={`${id}-metal`} x1="0" x2="1">
          <stop offset="0" stopColor="#72777a" />
          <stop offset=".44" stopColor="#f3f0e5" />
          <stop offset=".72" stopColor="#929699" />
          <stop offset="1" stopColor="#53585b" />
        </linearGradient>
        <linearGradient id={`${id}-head`} x1="0" x2="1" y1="0" y2="1">
          <stop offset="0" stopColor="#e1a476" />
          <stop offset=".5" stopColor="#a75835" />
          <stop offset="1" stopColor="#71371f" />
        </linearGradient>
      </defs>
      <path d="M48 100h4l-1 77-1 5-1-5z" fill={`url(#${id}-metal)`} />
      <path d="M29 84v13a21 8 0 0 0 42 0V84z" fill="#71371f" />
      <ellipse cx="50" cy="84" rx="21" ry="8" fill={`url(#${id}-head)`} />
      <path d="M40 34c2 15 5 25 3 34-2 8-11 13-14 19h42c-3-6-12-11-14-19-2-9 1-19 3-34z" fill={`url(#${id}-head)`} />
      <path d="M16 19v15a34 13 0 0 0 68 0V19z" fill={`url(#${id}-head)`} />
      <ellipse cx="50" cy="19" rx="34" ry="13" fill="#d68f5c" />
      <ellipse cx="39" cy="15" rx="12" ry="4" fill="#fff0d9" opacity=".72" />
      <path d="M23 35c4 4 9 6 15 7" fill="none" stroke="#fff0d9" strokeLinecap="round" strokeOpacity=".58" strokeWidth="2" />
    </svg>
  );
}

export default function AgnosTearFooter() {
  const pinId = `agnos-pin-${useId().replace(/:/g, '')}`;
  const [tear, setTear] = useState(0);

  function repin() {
    setTear((current) => (current === 0 ? 1 : 0));
  }

  function backToTop() {
    window.scrollTo({ top: 0, behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  }

  return (
    <footer className="agnos-tear-footer" data-tear={tear}>
      <div className="agnos-tear-footer__fiber" aria-hidden="true" />
      <div className="agnos-tear-footer__sheet" aria-hidden="true" />

      <div className="agnos-tear-footer__top">
        <div className="agnos-tear-footer__top-links">
          <button className="agnos-tear-footer__icon-button" type="button" onClick={backToTop} aria-label="Back to top" title="Back to top">
            <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M12 19V5m-6 6 6-6 6 6" /></svg>
          </button>
          <a className="agnos-tear-footer__repo" href="https://github.com/tarunteju2/agn-1" target="_blank" rel="noopener noreferrer" aria-label="Agnos on GitHub">
            <GitHubMark />
            <span>GitHub</span>
          </a>
        </div>
        <a className="agnos-tear-footer__home" href="/" aria-label="Agnos home">
          <AgnosMark className="agnos-tear-footer__mark" />
          <span>AGNOS</span>
        </a>
        <span className="agnos-tear-footer__edition">PHASE 0 <i aria-hidden="true">/</i> LOCAL</span>
      </div>

      <div className="agnos-tear-footer__status">
        <span className="agnos-tear-footer__status-dot" aria-hidden="true" />
        <span>Local control plane</span>
        <span className="agnos-tear-footer__status-detail">Loopback-bound · development software</span>
      </div>

      <div className="agnos-tear-footer__columns">
        <nav className="agnos-tear-footer__column" aria-label="Product">
          <h2>Product</h2>
          <ul>
            <li><a href="/">Overview</a></li>
            <li><a href="/#station-1">The loop</a></li>
            <li><a href="/console">Console</a></li>
          </ul>
        </nav>
        <nav className="agnos-tear-footer__column agnos-tear-footer__column--right" aria-label="Evidence">
          <h2>Evidence</h2>
          <ul>
            <li><a href="/#station-3">Run artifacts</a></li>
            <li><a href="/#station-3">Trace status</a></li>
            <li><a href="/#station-4">System limits</a></li>
          </ul>
        </nav>
      </div>

      <button className="agnos-tear-footer__pin" type="button" onClick={repin} aria-label="Tear a new edge" aria-pressed={tear === 1} title="Pull the pin to re-tear the paper">
        <Pushpin id={pinId} />
      </button>

      <div className="agnos-tear-footer__print">
        <span className="agnos-tear-footer__print-kicker">Evidence control</span>
        <a className="agnos-tear-footer__wordmark" href="/">Agnos<span aria-hidden="true">.</span></a>
      </div>

      <a className="agnos-tear-footer__paper-link agnos-tear-footer__paper-link--left" href="/#station-4">
        <span>Boundaries</span>
        <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M12 3 5 6v5c0 4.5 2.8 7.8 7 10 4.2-2.2 7-5.5 7-10V6z" /><path d="m9 12 2 2 4-4" /></svg>
      </a>
      <a className="agnos-tear-footer__paper-link agnos-tear-footer__paper-link--right" href="/#station-3">
        <span>Artifacts</span>
        <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z" /><path d="M14 3v6h6M8 14h8M8 17h6" /></svg>
      </a>

      <div className="agnos-tear-footer__base">
        <span>© 2026 Agnos · Rev 0.1</span>
        <span className="agnos-tear-footer__base-credit">Phase 0 developer preview. Not production-ready. Use only operator-controlled systems and synthetic data; do not expose the API or worker publicly.</span>
        <a href="/login?next=/console">Sign in <span aria-hidden="true">↗</span></a>
      </div>
    </footer>
  );
}
