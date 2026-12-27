import { useEffect, useState, useRef, useCallback } from 'react';
import { createRoot } from 'react-dom/client';
import { ParentDashboard } from './ParentDashboard.jsx';
import { AdminParentInbox } from './AdminParentInbox.jsx';
import { AuditLogs } from './AuditLogs.jsx';
import { PerformanceAnalytics } from './PerformanceAnalytics.jsx';
import { Overview, Records, Routes } from './Admin.jsx';
import { api, isDemo, AUTH_EXPIRED_EVENT } from './api.js';
import { DEMO_KEY, NAVIGATION } from './data.js';
import { Landing, Login } from './PublicPages.jsx';
import { Brand, Icon } from './Brand.jsx';
import { DriverTrip, ParentTrip } from './TripViews.jsx';
import { readPreference, writePreference, viewKey } from './sessionNavigation.js';
import { retainNavigationSnapshot } from './liveNavigation.js';
import './styles.css';

function App() {
  const [page, setPage] = useState(isDemo?'landing':'checking');
  const [restoreError,setRestoreError]=useState('');
  const [attempt,setAttempt]=useState(0);
  const sessionRef=useRef(null);
  const [session, setSession] = useState(null);
  const [view, setView] = useState('');
  const [data, setData] = useState(null);
  const [message, setMessage] = useState(null);
  const [signingOut, setSigningOut] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);

  function go(next) {
    setPage(next);
    window.scrollTo(0, 0);
  }

  function notify(text) {
    setMessage({ text });
  }

  function clearSession(next='login') {
    sessionRef.current=null;
    setSession(null);setData(null);setView('');setPage(next);setMenuOpen(false);
  }

  function loadDashboard(user,dashboard) {
    const navigation=NAVIGATION[user.role];
    if(!navigation)throw new Error('This account has an unsupported role.');
    const allowed=navigation.map(([id])=>id);
    sessionRef.current=user;
    setSession(user);setData(dashboard);
    setView(readPreference(viewKey(user),allowed,allowed[0]));
    go('dashboard');
  }
  useEffect(()=>{
    if(isDemo)return;
    let alive=true;
    setRestoreError('');setPage('checking');
    async function restore(){
      try{
        const user=await api.session();
        if(!alive)return;
        if(!user){clearSession('landing');return;}
        const dashboard=await api.dashboard(user.role);
        if(alive)loadDashboard(user,dashboard);
      }catch(error){
        if(!alive)return;
        if(error.status===401){clearSession('login');return;}
        setRestoreError(error.message);
      }
    }
    restore();
    return()=>{alive=false;};
  },[attempt]);

  useEffect(()=>{
    if(isDemo)return;
    const expired=()=>{
      if(!sessionRef.current)return;
      clearSession('login');notify('Your session expired. Please sign in again.');
    };
    window.addEventListener(AUTH_EXPIRED_EVENT,expired);
    return()=>window.removeEventListener(AUTH_EXPIRED_EVENT,expired);
  },[]);
  useEffect(()=>{
    if(!session||isDemo)return;
    const check=()=>{
      if(Number.isFinite(session.expiresAt)&&session.expiresAt<=Date.now()&&sessionRef.current===session){
        clearSession('login');notify('Your session expired. Please sign in again.');
      }
    };
    check();
    const interval=setInterval(check,1000);
    document.addEventListener('visibilitychange',check);
    return()=>{clearInterval(interval);document.removeEventListener('visibilitychange',check);};
  },[session]);

  useEffect(()=>{
    if(session&&view&&NAVIGATION[session.role]?.some(([id])=>id===view))writePreference(viewKey(session),view);
  },[session,view]);

  useEffect(() => {
    if (!message) return;
    const timeout = setTimeout(() => setMessage(null), 2600);
    return () => clearTimeout(timeout);
  }, [message]);

  useEffect(() => {
    if (!isDemo || !['parent', 'driver'].includes(session?.role)) return;
    function sync(event) {
      if (event.key === DEMO_KEY)
        api
          .dashboard(session.role)
          .then(setData)
          .catch((error) => notify(error.message));
    }
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, [session]);

  async function signedIn(user) {
    const dashboard = await api.dashboard(user.role);
    loadDashboard(user,dashboard);

  }

  async function signOut() {
    setSigningOut(true);
    try {
      await api.signOut();
      clearSession('landing');
      setMessage(null);
      window.scrollTo(0,0);
    } catch (error) {
      notify(error.message);
    } finally {
      setSigningOut(false);
    }
  }

  const refresh = useCallback(async (childId, tripId) => {
    if(!session)return;
    const updated = await api.dashboard(session.role, childId, tripId);
    if(sessionRef.current===session)setData(previous => session.role === 'driver' ? retainNavigationSnapshot(previous, updated) : updated);
  },[session]);
  const onSaved=useCallback(updated=>{if(sessionRef.current===session)setData(previous=>session?.role==='driver'?retainNavigationSnapshot(previous,updated):updated);},[session]);
  const props = { data, onSaved, notify, refresh, account:session };
  return (
    <>
      {page === 'checking' && <main className="login"><div className="card" role="status"><h2>{restoreError?'Unable to restore your session':'Checking your session…'}</h2>{restoreError?<><p className="error">{restoreError}</p><p className="mu">Your session has not been cleared. Try again when the backend is available.</p><button className="btn pri" onClick={()=>setAttempt(n=>n+1)}>Retry</button></>:<p className="mu">Reconnecting to SmartRoute.</p>}</div></main>}
      {page === 'landing' && <Landing onSignIn={() => go('login')} />}
      {page === 'login' && <Login onBack={() => go('landing')} onSignedIn={signedIn} />}
      {page === 'dashboard' && session && data && NAVIGATION[session.role] && (
        <div className="app">
          <aside className="side">
            <div className="side-header"><Brand/><button className="mobile-menu" type="button" aria-label={menuOpen?'Close navigation':'Open navigation'} aria-expanded={menuOpen} aria-controls="dashboard-navigation" onClick={()=>setMenuOpen(v=>!v)}><Icon name={menuOpen?'close':'menu'} size={24}/></button></div>
            <div className={`side-content ${menuOpen?'menu-open':''}`} id="dashboard-navigation">
              <nav aria-label="Dashboard" className="side-nav">
                {NAVIGATION[session.role].map(([id,label])=>(
                  <button type="button" key={id} className={view===id?'on':''} aria-current={view===id?'page':undefined} onClick={()=>{setView(id);setMenuOpen(false);window.scrollTo(0,0);}}><Icon name={id} size={19}/><span>{label}</span></button>
                ))}
              </nav>
              <div className="side-account"><div className="account-avatar" aria-hidden="true">{(session.name||session.role).trim().slice(0,1).toUpperCase()}</div><div className="account-details"><strong>{session.name}</strong><span>{session.role==='admin'?'Administrator':session.role==='driver'?'Driver':'Parent'}</span></div></div>
              <button className="sign-out" type="button" onClick={signOut} disabled={signingOut}><Icon name="logout" size={19}/><span>{signingOut?'Signing out…':'Sign out'}</span></button>
            </div>
          </aside>
          <main className="main">
            {view === 'overview' && <Overview data={data} />}
            {['students', 'drivers', 'buses', 'parents', 'schools'].includes(view) && (
              <Records key={view} type={view} {...props} />
            )}
            {view === 'routes' && <Routes {...props} />}
            {view === 'analytics' && <PerformanceAnalytics {...props} />}
            {view === 'parent-inbox' && <AdminParentInbox {...props} />}
            {view === 'audit-logs' && session.role==='admin' && <AuditLogs />}
            {view === 'trip' && <DriverTrip {...props} />}
            {view === 'child' && (
              isDemo ? <ParentTrip data={data} refresh={refresh} /> : <ParentDashboard data={data} account={session} />
            )}
          </main>
        </div>
      )}
      {message && (
        <div id="toast" role="status">
          {message.text}
        </div>
      )}
    </>
  );
}

createRoot(document.getElementById('root')).render(<App />);
