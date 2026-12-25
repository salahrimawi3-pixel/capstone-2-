import { useState } from 'react';
import { api, isDemo } from './api.js';
import { ACCOUNTS, initialDemo } from './data.js';
import { optimize } from './optimizer.js';
import { RouteMap } from './RouteMap.jsx';
import { Button, Metrics, km, mins } from './ui.jsx';

const preview = optimize(initialDemo().students, 0.6);
const features = [
  [
    'Smart Route Optimization',
    'Nearest-stop construction plus 2-opt improvement over multiple student stops.',
  ],
  [
    'Traffic-Aware Planning',
    'Heavier traffic shifts the cost from distance toward travel time (simulated).',
  ],
  ['Estimated Arrival Times', 'ETA from cumulative leg times. Live estimates require a traffic feed.'],
  ['Student Location Management', 'Add, edit and remove pickup locations and parent details.'],
  ['Trip Management', 'Select students, generate routes and review trip history.'],
  ['Transportation Analytics', 'Trip counts, distance and savings at a glance.'],
];
const steps = [
  'Add students and pickup locations',
  'Pick a bus and the students for the trip',
  'Generate an optimized route under simulated traffic',
  'Driver follows ordered stops and checks them off',
];

export function Landing({ onSignIn }) {
  const scrollToFeatures = () =>
    document.getElementById('features')?.scrollIntoView({ behavior: 'smooth' });

  const scrollToHow = () =>
    document.getElementById('how-it-works')?.scrollIntoView({ behavior: 'smooth' });

  return (
    <div className="landing-page">
      <header className="landing-nav">
        <a className="landing-brand" href="#top" aria-label="SmartRoute home">
          <span className="brand-mark">S</span>
          <span>SmartRoute <small>AMMAN</small></span>
        </a>
        <nav className="landing-links" aria-label="Main navigation">
          <button type="button" onClick={scrollToFeatures}>Features</button>
          <button type="button" onClick={scrollToHow}>How it works</button>
          <Button variant="pri" onClick={onSignIn}>Sign in <span aria-hidden="true">→</span></Button>
        </nav>
      </header>

      <main id="top">
        <section className="landing-hero">
          <div className="hero-inner">
            <div className="hero-copy">
              <div className="hero-eyebrow"><span className="live-dot" /> SCHOOL TRANSPORT, PLANNED SMARTER</div>
              <h1>Better routes.<br /><span>Smarter school runs.</span></h1>
              <p className="hero-description">
                Plan efficient school bus journeys across Amman. Organize student pickup points,
                optimize stop order, and give drivers a clear route to follow.
              </p>
              <div className="hero-actions">
                <Button variant="pri" onClick={onSignIn}>Get started <span aria-hidden="true">→</span></Button>
                <button className="text-action" type="button" onClick={scrollToFeatures}>Explore the platform <span aria-hidden="true">↓</span></button>
              </div>
              <div className="hero-proof">
                <span className="proof-icon">⌖</span>
                <span><b>Designed for Amman</b><small>School transport route planning prototype</small></span>
              </div>
            </div>

            <div className="hero-visual">
              <div className="visual-topline"><span><i /> ROUTE PREVIEW</span><span className="preview-chip"></span></div>
              <div className="preview-map-wrap"><RouteMap route={preview} /></div>
              <div className="preview-summary">
                <div><small>Estimated distance</small><b>{km(preview.optimized.km)} <em>km</em></b></div>
                <div><small>Estimated duration</small><b>{mins(preview.optimized.minutes)} <em>min</em></b></div>
                <div><small>Student stops</small><b>{preview.order.length}</b></div>
              </div>
              <p className="preview-note"></p>
            </div>
          </div>
          <div className="hero-bottom-glow" />
        </section>

        <section className="landing-value-strip" aria-label="Platform highlights">
          <div><span className="value-symbol">↗</span><b>Optimized stop order</b><small>Plan an efficient sequence</small></div>
          <div><span className="value-symbol">◷</span><b>Estimated travel times</b><small>Understand trip duration</small></div>
          <div><span className="value-symbol">◎</span><b>Driver-friendly workflow</b><small>Clear stops and checklists</small></div>
        </section>

        <section className="landing-section" id="features">
          <div className="section-heading">
            <span className="section-kicker">THE PLATFORM</span>
            <h2>Everything needed for a more organized school run.</h2>
            <p>One place to manage student locations, plan bus routes, and coordinate each trip.</p>
          </div>
          <div className="landing-feature-grid">
            {features.map(([title, description], i) => (
              <article className="landing-feature-card" key={title}>
                <span className="feature-index">0{i + 1}</span>
                <div className="feature-icon" aria-hidden="true">{['⌁', '◷', '⌖', '♙', '⇄', '▥'][i]}</div>
                <h3>{title}</h3>
                <p>{description}</p>
              </article>
            ))}
          </div>
        </section>

        <section className="landing-how" id="how-it-works">
          <div className="how-inner">
            <div className="section-heading how-heading">
              <span className="section-kicker">A SIMPLE WORKFLOW</span>
              <h2>From student list to planned route.</h2>
              <p>A straightforward process for administrators and bus drivers.</p>
            </div>
            <div className="landing-steps">
              {steps.map((step, i) => (
                <article className="landing-step" key={step}>
                  <div className="step-number">0{i + 1}</div>
                  <div className="step-line" />
                  <h3>{['Add student locations', 'Choose the bus and students', 'Generate the optimized route', 'Follow stops and update progress'][i]}</h3>
                  <p>{step}</p>
                </article>
              ))}
            </div>
          </div>
        </section>

        <section className="landing-targets">
          <div className="targets-copy">
            <span className="section-kicker">PROJECT EVALUATION</span>
            <h2>Built with measurable goals in mind.</h2>
            <p>These are proposed evaluation targets for the capstone prototype, not verified production results.</p>
          </div>
          <div className="target-grid">
            {[
              ['', 'Shorter route distance'],
              ['', 'Shorter completion time'],
              ['', 'ETA accuracy'],
              ['', 'Lower fuel use'],
            ].map(([value, label]) => (
              <div className="target-item" key={label}><b>{value}</b><span>{label}</span></div>
            ))}
          </div>
        </section>

        <section className="landing-cta">
          <div><span className="section-kicker">READY TO EXPLORE?</span><h2>See how SmartRoute works.</h2><p>Sign in to explore the administrator and driver experience.</p></div>
          <Button variant="pri" onClick={onSignIn}>Open SmartRoute <span aria-hidden="true">→</span></Button>
        </section>
      </main>

      <footer className="landing-footer">
        <a className="landing-brand footer-brand" href="#top"><span className="brand-mark">S</span><span>SmartRoute <small>AMMAN</small></span></a>
        <span>Smart Traffic Aware Route Planner · Amman, Jordan</span>
        <span className="footer-version">HTU</span>
      </footer>
    </div>
  );
}

export function Login({ onBack, onSignedIn }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [remember, setRemember] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(event) {
    event.preventDefault();
    if (busy) return;
    setError('');
    setBusy(true);
    try {
      const user = await api.signIn(email.trim(), password, remember);
      await onSignedIn(user);
    } catch (failure) {
      setError(failure.message);
      setBusy(false);
    }
  }

  return (
    <main className="login">
      <div className="card">
        <h2>Sign in</h2>
        {isDemo && (
          <>
            <div className="banner">
              <b>Demo authentication.</b> Choose an account below to fill in the sample credentials.
            </div>
            <div className="actions">
              {Object.entries(ACCOUNTS).map(([role, [mail, pass, name]]) => (
                <Button
                  variant="sm"
                  key={role}
                  disabled={busy}
                  onClick={() => {
                    setEmail(mail);
                    setPassword(pass);
                    setError('');
                  }}
                >
                  {name}
                </Button>
              ))}
            </div>
          </>
        )}
        <form onSubmit={submit}>
          <label htmlFor="email">Email</label>
          <input
            id="email"
            type="email"
            autoComplete="username"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            required
          />
          <label htmlFor="password">Password</label>
          <input
            id="password"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            required
          />
          {!isDemo&&<label className="check" style={{marginTop:12}}><input type="checkbox" checked={remember} onChange={event=>setRemember(event.target.checked)} disabled={busy}/> Keep me signed in for up to 30 days (driver and parent accounts)</label>}
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
          <p>
            <Button variant="pri" className="full" type="submit" disabled={busy}>
              {busy ? 'Signing in…' : 'Sign in'}
            </Button>
          </p>
        </form>
        <Button variant="sm" onClick={onBack} disabled={busy}>
          ← Back
        </Button>
      </div>
    </main>
  );
}
