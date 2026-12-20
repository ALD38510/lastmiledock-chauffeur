// LastMile Dock : comptes et synchro (Supabase). Utilisé par l'appli gérant (/app/) et l'appli chauffeur (/v2/).
// Tout passe par window.LMD. Si le serveur n'est pas configuré, LMD.enabled = false et rien ne change.
(function () {
  const CFG = window.LMD_CFG || {};
  const QKEY = 'lmd-queue';
  const L = { enabled: !!(CFG.url && CFG.key && window.supabase), ready: false, user: null, company: null, companies: [], fns: [] };
  let sb = null;

  const emit = () => L.fns.forEach(f => { try { f(L) } catch (e) { console.error(e) } });
  L.on = f => { L.fns.push(f); if (L.ready) f(L) };

  L.msg = e => {
    const m = String((e && (e.message || e.error_description || e.msg)) || e || '');
    if (/Invalid login credentials/i.test(m)) return 'E-mail ou mot de passe incorrect.';
    if (/already registered|already exists/i.test(m)) return 'Ce compte existe déjà : utilisez « Me connecter ».';
    if (/at least 6|Password should/i.test(m)) return 'Mot de passe : 6 caractères minimum.';
    if (/valid email|invalid format|Unable to validate email/i.test(m)) return 'Adresse e-mail pas valide.';
    if (/Email not confirmed/i.test(m)) return 'Confirmez d\'abord l\'e-mail reçu, puis reconnectez-vous.';
    if (/rate limit|too many/i.test(m)) return 'Trop d\'essais d\'affilée : réessayez dans quelques minutes.';
    if (/Failed to fetch|NetworkError|network/i.test(m)) return 'Pas de réseau : réessayez quand ça capte.';
    return m || 'Erreur inconnue';
  };

  async function loadCo() {
    L.companies = []; L.company = null;
    if (!L.user) return;
    const { data, error } = await sb.from('members').select('company_id,role,name,companies(name,kind,verified,kbis_path)').eq('user_id', L.user.id);
    if (error) throw error;
    L.companies = data || [];
    const pick = localStorage.getItem('lmd-co');
    const m = L.companies.find(x => x.company_id === pick) || L.companies[0];
    L.company = m ? { id: m.company_id, name: (m.companies && m.companies.name) || '', kind: (m.companies && m.companies.kind) || 'societe', verified: !!(m.companies && m.companies.verified), kbis: (m.companies && m.companies.kbis_path) || '', role: m.role, me: m.name } : null;
  }

  L.init = async () => {
    if (!L.enabled) { L.ready = true; emit(); return L }
    try {
      sb = window.supabase.createClient(CFG.url, CFG.key, { auth: { persistSession: true, autoRefreshToken: true, storageKey: 'lmd-auth' } });
      const { data } = await sb.auth.getSession();
      L.user = (data && data.session && data.session.user) || null;
      if (L.user) await loadCo();
    } catch (e) { console.warn('LMD init', e); L.offline = true }
    L.ready = true; emit(); flush();
    return L;
  };

  L.signUp = async (email, pw) => {
    const { data, error } = await sb.auth.signUp({ email: email.trim(), password: pw });
    if (error) throw error;
    if (data.session) L.user = data.user;
    else {
      const r = await sb.auth.signInWithPassword({ email: email.trim(), password: pw });
      if (r.error) throw r.error;
      L.user = r.data.user;
    }
    await loadCo(); emit();
  };
  L.signIn = async (email, pw) => {
    const { data, error } = await sb.auth.signInWithPassword({ email: email.trim(), password: pw });
    if (error) throw error;
    L.user = data.user; await loadCo(); emit();
  };
  L.signOut = async () => { try { await sb.auth.signOut() } catch (e) {} L.user = null; L.company = null; L.companies = []; emit() };

  L.createCompany = async (name, me, info) => {
    const { data, error } = await sb.rpc('create_company', { p_name: name, p_me: me || '', p_info: info || {} });
    if (error) throw error;
    localStorage.setItem('lmd-co', data); await loadCo(); emit();
  };
  L.join = async (code, me, info) => {
    const { data, error } = await sb.rpc('join_company', { p_code: String(code).toUpperCase().trim(), p_me: me || '', p_info: info || {} });
    if (error) throw error;
    localStorage.setItem('lmd-co', data); await loadCo(); emit();
  };
  // Kbis : fichier privé dans le stockage, dossier = id de la société (gérant seulement)
  L.uploadKbis = async (file) => {
    if (!L.company) throw new Error('Créez d\'abord votre société.');
    const ext = ((file.name || '').split('.').pop() || 'pdf').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 5) || 'pdf';
    const path = `${L.company.id}/kbis-${Date.now()}.${ext}`;
    const up = await sb.storage.from('kbis').upload(path, file, { upsert: false, contentType: file.type || undefined });
    if (up.error) throw up.error;
    const { error } = await sb.from('companies').update({ kbis_path: path }).eq('id', L.company.id);
    if (error) throw error;
    L.company.kbis = path; emit(); return path;
  };
  L.invite = async () => {
    const { data, error } = await sb.rpc('make_invite', { p_company: L.company.id, p_role: 'chauffeur' });
    if (error) throw error;
    return data;
  };
  L.members = async () => {
    const { data, error } = await sb.from('members').select('user_id,role,name').eq('company_id', L.company.id).order('name');
    if (error) throw error;
    return data || [];
  };
  L.list = async (kind, limit = 300) => {
    const { data, error } = await sb.from('records').select('id,owner,kind,key,data,updated_at').eq('company_id', L.company.id).eq('kind', kind).order('updated_at', { ascending: false }).limit(limit);
    if (error) throw error;
    return data || [];
  };
  L.del = async id => { const { error } = await sb.from('records').delete().eq('id', id); if (error) throw error };

  // Envoi : tout de suite si possible, sinon mis de côté et renvoyé dès que le réseau revient.
  const getQ = () => { try { return JSON.parse(localStorage.getItem(QKEY)) || [] } catch (e) { return [] } };
  const setQ = q => { try { localStorage.setItem(QKEY, JSON.stringify(q.slice(-200))) } catch (e) {} };
  async function send(it) {
    const { error } = await sb.from('records').upsert({ company_id: it.c, kind: it.k, key: it.key, data: it.d }, { onConflict: 'company_id,kind,key' });
    if (error) throw error;
  }
  L.put = async (kind, key, data) => {
    if (!L.enabled || !L.user || !L.company) return false;
    const it = { c: L.company.id, k: kind, key: String(key), d: data };
    try { await send(it); L.lastSent = Date.now(); emit(); return true }
    catch (e) { const q = getQ().filter(x => !(x.c === it.c && x.k === it.k && x.key === it.key)); q.push(it); setQ(q); emit(); return false }
  };
  L.pending = () => getQ().length;
  async function flush() {
    if (!L.enabled || !L.user) return;
    const q = getQ(); if (!q.length) return;
    const left = [];
    for (const it of q) { try { await send(it) } catch (e) { left.push(it) } }
    setQ(left); if (left.length < q.length) { L.lastSent = Date.now(); emit() }
  }
  L.flush = flush;
  window.addEventListener('online', flush);

  window.LMD = L;
  L.init();
})();
