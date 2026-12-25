const paths = {
  overview: <><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></>,
  students: <><path d="m2 9 10-5 10 5-10 5L2 9Zm4 2v6c3 3 9 3 12 0v-6M22 9v6"/></>,
  drivers: <><circle cx="12" cy="7" r="4"/><path d="M4 21v-2a8 8 0 0 1 16 0v2"/></>,
  parents: <><circle cx="9" cy="7" r="3"/><path d="M2 20v-2a7 7 0 0 1 14 0v2m1-16a3 3 0 0 1 0 6m2 4a5 5 0 0 1 3 5v1"/></>,
  home: <><path d="m3 10 9-7 9 7v11h-6v-7H9v7H3z"/></>,
  schedules: <><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M7 3v4m10-4v4M3 10h18m-13 4h3m3 0h3m-9 3h3"/></>,
  schools: <><path d="M3 21h18M5 21V10l7-6 7 6v11M10 21v-6h4v6M9 11h6M12 4V2"/></>,
  buses: <><rect x="4" y="3" width="16" height="15" rx="3"/><path d="M4 11h16M8 6h8M7 18v3m10-3v3M2 8v3m20-3v3"/><circle cx="8" cy="15" r=".8"/><circle cx="16" cy="15" r=".8"/></>,
  routes: <><circle cx="5" cy="6" r="2"/><circle cx="19" cy="18" r="2"/><path d="M7 6h9a4 4 0 0 1 0 8H8a2 2 0 0 0 0 4h9"/></>,
  analytics: <><path d="M3 3v18h18M7 16v-4m5 4V7m5 9v-6"/></>,
  'parent-inbox': <><rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/></>,
  trip: <><path d="m3 11 18-8-8 18-2-8-8-2Z"/></>,
  child: <><circle cx="12" cy="8" r="4"/><path d="M4 21v-1a8 8 0 0 1 16 0v1"/></>,
  logout: <><path d="M10 17l5-5-5-5m5 5H3m10-9h5a3 3 0 0 1 3 3v12a3 3 0 0 1-3 3h-5"/></>,
  menu: <path d="M4 6h16M4 12h16M4 18h16"/>,
  close: <path d="m6 6 12 12M18 6 6 18"/>,
  arrow: <path d="M4 12h15m-6-6 6 6-6 6"/>,
  back: <path d="M20 12H5m6-6-6 6 6 6"/>,
  location: <><path d="M20 10c0 5-8 11-8 11S4 15 4 10a8 8 0 0 1 16 0Z"/><circle cx="12" cy="10" r="2.5"/></>,
  clock: <><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></>,
  shield: <><path d="M12 3 4 6v6c0 5 8 9 8 9s8-4 8-9V6l-8-3Z"/><path d="m8 12 3 3 5-6"/></>,
  eye: <><path d="M2 12s4-6 10-6 10 6 10 6-4 6-10 6S2 12 2 12Z"/><circle cx="12" cy="12" r="2.5"/></>,
  eyeOff: <><path d="M3 3l18 18M10 6.2A11 11 0 0 1 12 6c6 0 10 6 10 6a14 14 0 0 1-3 3.5M6.2 7.3A17 17 0 0 0 2 12s4 6 10 6a10 10 0 0 0 4.5-1"/></>,
};

export function Icon({ name, size=20, className='' }) {
  return <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[name] || paths.routes}</svg>;
}

export function Brand({ className='' }) {
  return <span className={'brand '+className}><img src={import.meta.env.BASE_URL+'smartroute-icon.svg'} alt="" width="36" height="36"/><span>SmartRoute</span></span>;
}
