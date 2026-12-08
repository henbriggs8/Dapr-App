import { useEffect, useRef, useState, type ReactNode } from "react";
import "./pro-website.css";

export const marketingHome = "https://dapr-at-home.clearpetal22.chatgpt.site/";
const guide = marketingHome + "for-pros/onboarding/";
const appStore = "https://apps.apple.com/us/app/dapr/id6784130029";
const menu = [
  { label: "How it works", path: "how-it-works/" },
  { label: "For pros", path: "for-pros/" },
  { label: "Our vision", path: "our-vision/" },
  { label: "Company", path: "company/" },
];
type ProScreen = "Application" | "Application status" | "Sign in" | "Privacy" | "Terms";

export function proWebsiteScreen(path: string, search: string): ProScreen | null {
  const route = path.replace(/\/$/, "");
  const params = new URLSearchParams(search);
  if (route === "/providers/apply") return "Application";
  if (route === "/providers/apply/status") return "Application status";
  if (route === "/auth" || route.startsWith("/auth/")) {
    const returnTo = params.get("redirect");
    if (params.get("provider") === "1" || returnTo === "/providers/apply" || returnTo === "/providers/apply/status") return "Sign in";
  }
  if (params.get("from") === "pro") {
    if (route === "/privacy") return "Privacy";
    if (route === "/terms") return "Terms";
  }
  return null;
}

function Wordmark() {
  return <a className="pw-brand" href={marketingHome} aria-label="Dapr home">
    <img src="/pro-website/wordmark.svg" alt="Dapr" width="90" height="38" />
  </a>;
}

function WebsiteLinks({ withHome = false }: { withHome?: boolean }) {
  return <>
    {withHome && <a href={marketingHome}>Home</a>}
    {menu.map(({ path, label }) =>
      <a key={path} href={marketingHome + path} aria-current={path === "for-pros/" ? "location" : undefined}>{label}</a>
    )}
  </>;
}

export function ProWebsiteFrame({ screen, children }: { screen: ProScreen; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const previous = document.title;
    document.title = screen + " | Dapr Pro";
    setOpen(false);
    return () => { document.title = previous; };
  }, [screen]);

  return <div className="pro-website">
    <a className="pw-skip" href="#pro-main">Skip to content</a>
    <header className="pw-header" onKeyDown={event => {
      if (open && event.key === "Escape") { setOpen(false); toggle.current?.focus(); }
    }}>
      <div className="pw-width pw-header-row">
        <button ref={toggle} className="pw-menu-toggle" type="button" aria-label={open ? "Close menu" : "Menu"}
          aria-controls="pro-mobile-menu" aria-expanded={open} onClick={() => setOpen(!open)}>
          <span aria-hidden="true" />
        </button>
        <Wordmark />
        <nav className="pw-desktop-nav" aria-label="Main navigation"><WebsiteLinks /></nav>
        <a className="pw-app-link" href={appStore}>Get the app</a>
      </div>
      <nav id="pro-mobile-menu" className="pw-mobile-nav" aria-label="Mobile navigation" hidden={!open}>
        <WebsiteLinks withHome /><a href={marketingHome + "waitlist/"}>City waitlist</a>
      </nav>
    </header>
    <main id="pro-main" className="pw-width pw-main" data-screen={screen} tabIndex={-1}>
      <nav className="pw-crumb" aria-label="Breadcrumb">
        <a href={guide}>Pro onboarding</a><span aria-hidden="true">/</span><span aria-current="page">{screen}</span>
      </nav>
      {children}
    </main>
    <footer className="pw-footer"><div className="pw-width">
      <div className="pw-footer-main">
        <div><Wordmark /><p>At-home car washes by vetted local pros.</p></div>
        <nav className="pw-footer-nav" aria-label="Footer navigation"><WebsiteLinks withHome /></nav>
      </div>
      <div className="pw-footer-base">
        <small>© 2026 Dapr</small><div>
          <a href={marketingHome + "waitlist/"}>City waitlist</a>
          <a href={marketingHome + "company/#careers"}>Careers</a>
          <a href="/privacy?from=pro">Privacy</a>
        </div>
      </div>
    </div></footer>
  </div>;
}
