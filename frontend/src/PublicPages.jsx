import { useState } from 'react';
import { api, isDemo } from './api.js';
import { ACCOUNTS } from './data.js';
import { Button } from './ui.jsx';
import { Brand, Icon } from './Brand.jsx';

const features = [
  ['routes', 'Traffic-aware routing', 'Plan pickup order with road travel times and traffic conditions.'],
  ['location', 'Live bus tracking', 'Follow active school buses and see estimated arrival times.'],
  ['parents', 'Parent communication', 'Report absences, request pickup changes and receive trip updates.'],
  ['analytics', 'Fleet management', 'Manage buses, students and drivers, and compare route performance.'],
];
const steps = [
  ['Plan the trip', 'Assign students to a bus and generate the pickup route.'],
  ['Drive the route', 'Follow the next stop, confirm pickups and adjust to changing traffic.'],
  ['Keep families informed', 'Parents can check their child’s trip status and bus location.'],
];

export function Landing({ onSignIn }) {
  return (
    <div className="landing-page" id="top">
      <header className="landing-nav">
        <a className="brand-link" href="#top" aria-label="SmartRoute home"><Brand /></a>
        <nav className="landing-links" aria-label="Main navigation">
          <a href="#features">Features</a>
          <a href="#how-it-works">How it works</a>
          <Button variant="pri" onClick={onSignIn}>Sign in <Icon name="arrow" size={17}/></Button>
        </nav>
      </header>
      <main>
        <section className="landing-hero">
          <div className="hero-inner">
            <div className="hero-copy">
              <h1>Better journeys<br/>for every <span>school day.</span></h1>
              <p>Plan efficient school bus routes, follow buses in real time and keep families informed — all in one place.</p>
              <div className="hero-actions">
                <Button variant="pri" onClick={onSignIn}>Sign in to SmartRoute <Icon name="arrow" size={18}/></Button>
                <a href="#features">Explore features</a>
              </div>
              <div className="hero-location"><Icon name="location" size={17}/> Made for schools in Amman, Jordan</div>
            </div>
            <div className="hero-photo">
              <img src={import.meta.env.BASE_URL+'school-bus-amman.webp'} alt="Illustrative school bus travelling through an Amman neighborhood" width="1200" height="800" fetchPriority="high"/>
            </div>
          </div>
        </section>
        <section className="landing-section" id="features">
          <div className="section-heading"><h2>School transport, connected.</h2></div>
          <div className="landing-feature-grid">
            {features.map(([icon,title,description]) => <article className="landing-feature-card" key={title}><div className="feature-icon"><Icon name={icon} size={25}/></div><h3>{title}</h3><p>{description}</p></article>)}
          </div>
        </section>
        <section className="landing-how" id="how-it-works">
          <div className="how-inner">
            <div className="section-heading"><h2>How SmartRoute works</h2></div>
            <div className="landing-steps">
              {steps.map(([title,description],i) => <article className="landing-step" key={title}><span className="step-number">{i+1}</span><div><h3>{title}</h3><p>{description}</p></div></article>)}
            </div>
          </div>
        </section>
      </main>
      <footer className="landing-footer"><a className="brand-link" href="#top"><Brand/></a><span>SmartRoute · Amman, Jordan</span><Button onClick={onSignIn}>Sign in <Icon name="arrow" size={16}/></Button></footer>
    </div>
  );
}

export function Login({ onBack, onSignedIn }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [remember, setRemember] = useState(false);
  const [showPassword,setShowPassword] = useState(false);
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
    <main className="login sign-in-page">
      <div className="login-form-side">
        <header className="login-header"><button type="button" className="brand-link plain-button" onClick={onBack} disabled={busy}><Brand/></button><button type="button" className="text-button" onClick={onBack} disabled={busy}><Icon name="back" size={17}/> Back to home</button></header>
        <div className="login-form">
          <h1>Sign in</h1>
          <p className="mu">Welcome to SmartRoute.</p>
          {isDemo && <div className="demo-login"><p>Choose a demo account</p><div className="actions">{Object.entries(ACCOUNTS).map(([role,[mail,pass,name]]) => <Button variant="sm" key={role} disabled={busy} onClick={()=>{setEmail(mail);setPassword(pass);setError('');}}>{name}</Button>)}</div></div>}
          <form onSubmit={submit}>
            <label htmlFor="email">Email address</label>
            <input id="email" type="email" autoComplete="username" value={email} onChange={event=>setEmail(event.target.value)} required disabled={busy}/>
            <label htmlFor="password">Password</label>
            <div className="password-field"><input id="password" type={showPassword?'text':'password'} autoComplete="current-password" value={password} onChange={event=>setPassword(event.target.value)} required disabled={busy}/><button type="button" aria-label={showPassword?'Hide password':'Show password'} aria-pressed={showPassword} onClick={()=>setShowPassword(v=>!v)}><Icon name={showPassword?'eyeOff':'eye'}/></button></div>
            {!isDemo&&<label className="check remember-check" title="30 days for driver and parent accounts; administrator sessions expire sooner."><input type="checkbox" checked={remember} aria-description="Administrator sessions expire sooner for security." onChange={event=>setRemember(event.target.checked)} disabled={busy}/> Remember for 30 days</label>}
            {error&&<p className="error" role="alert">{error}</p>}
            <Button variant="pri" className="full login-submit" type="submit" disabled={busy}>{busy?'Signing in…':'Sign in'} {!busy&&<Icon name="arrow" size={18}/>}</Button>
          </form>
        </div>
      </div>
      <div className="login-photo" aria-hidden="true"><img src={import.meta.env.BASE_URL+'school-bus-amman.webp'} alt=""/></div>
    </main>
  );
}
