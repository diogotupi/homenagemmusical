(() => {
  'use strict';

  const pixelId = '1715559753302033';
  const consentKey = 'hm:publicidade:v1';
  const purchasesKey = 'hm:compras:v1';
  const officialSite = ['hmusical.com.br', 'www.hmusical.com.br'].includes(location.hostname);
  const preferencesOnly = location.pathname === '/termos.html';
  const checkoutKeys = new Set();
  const originKey = 'hm:origem:v1';

  // Guarda de onde a visita veio (UTMs do anúncio, clique da Meta ou site de origem)
  // só nesta aba, para ir junto com o pedido. Funciona mesmo sem aceitar os cookies,
  // porque não usa o Pixel nem envia nada a terceiros.
  (function captureOrigin() {
    const query = new URLSearchParams(location.search);
    const part = key => (query.get(key) || '').replace(/[^\p{L}\p{N} ._|:()+-]/gu, '').slice(0, 80);
    const utm = ['utm_source', 'utm_campaign', 'utm_content'].map(part).filter(Boolean);
    let origin = '';
    if (utm.length) origin = utm.join(' | ');
    else if (query.has('fbclid')) origin = 'Meta (clique em anúncio ou link, sem UTM)';
    else if (document.referrer) {
      try {
        const host = new URL(document.referrer).hostname;
        if (host && !/(^|\.)hmusical\.com\.br$/.test(host)) origin = 'Link de ' + host;
      } catch { /* Referência inválida. */ }
    }
    if (origin) {
      try { sessionStorage.setItem(originKey, origin); } catch { /* Navegação privada. */ }
    }
  })();
  const sent = new Set();
  let consent = false;
  let started = false;

  // As URLs de retorno dão acesso aos downloads. Remova os parâmetros antes
  // de carregar qualquer script externo e preserve a recarga na mesma aba.
  if (/^\/sucesso(?:-download)?\.html$/.test(location.pathname) && location.search) {
    const query = new URLSearchParams(location.search);
    const order = query.get('order_id');
    const session = query.get('session_id');
    history.replaceState({ order, session }, '', location.pathname);
  }

  function read(key) {
    try { return localStorage.getItem(key); } catch { return null; }
  }

  function write(key, value) {
    try { localStorage.setItem(key, value); } catch { /* Navegação privada. */ }
  }

  const panel = document.createElement('aside');
  panel.className = 'hm-cookies';
  panel.setAttribute('aria-label', 'Preferências de cookies');
  panel.hidden = true;
  panel.innerHTML = [
    '<p>Podemos usar cookies do Pixel da Meta para medir visitas e compras e melhorar nossos anúncios? ',
    '<a href="/termos.html#publicidade" target="_blank" rel="noopener noreferrer">Saiba mais</a></p>',
    '<div><button type="button" data-choice="no">Recusar</button>',
    '<button type="button" data-choice="yes">Aceitar</button></div>',
  ].join('');
  // Fica fixo no rodapé da tela até a pessoa escolher, para não passar despercebido.
  document.body.append(panel);
  const settings = document.querySelector('[data-cookie-settings]');
  settings?.addEventListener('click', () => {
    document.body.append(panel);
    panel.hidden = false;
    panel.querySelector('button').focus();
  });

  function start() {
    if (started || !officialSite || preferencesOnly) return;
    // Somente o identificador do clique da Meta é necessário para atribuição.
    const clickId = new URLSearchParams(location.search).get('fbclid');
    if (location.search) {
      const search = clickId && /^[a-zA-Z0-9_-]{1,600}$/.test(clickId) ? '?fbclid=' + clickId : '';
      history.replaceState(history.state, '', location.pathname + search + location.hash);
    }
    function fbq() {
      if (fbq.callMethod) fbq.callMethod.apply(fbq, arguments);
      else fbq.queue.push(arguments);
    }
    fbq.push = fbq;
    fbq.loaded = true;
    fbq.version = '2.0';
    fbq.queue = [];
    window.fbq = window._fbq = fbq;
    fbq('set', 'autoConfig', false, pixelId);
    fbq('init', pixelId);
    fbq('track', 'PageView');
    const script = document.createElement('script');
    script.async = true;
    script.referrerPolicy = 'origin';
    script.src = 'https://connect.facebook.net/en_US/fbevents.js';
    document.head.append(script);
    started = true;
  }

  function choose(choice) {
    panel.hidden = preferencesOnly || choice === 'yes' || choice === 'no';
    consent = choice === 'yes';
    if (consent) {
      if (started) window.fbq('consent', 'grant');
      else start();
    } else {
      if (started) window.fbq('consent', 'revoke');
      for (const name of ['_fbp', '_fbc']) {
        for (const scope of ['', '; Domain=hmusical.com.br']) {
          document.cookie = name + '=; Max-Age=0; Path=/; SameSite=Lax' + scope;
        }
      }
    }
  }

  panel.querySelectorAll('button').forEach(button => {
    button.onclick = () => {
      write(consentKey, button.dataset.choice);
      choose(button.dataset.choice);
      settings?.focus({ preventScroll: true });
    };
  });
  window.addEventListener('storage', e => {
    if (e.key === consentKey || e.key === null) choose(read(consentKey));
  });

  function track(name, data, options) {
    if (!consent || !started) return false;
    try {
      window.fbq('track', name, data, options);
      return true;
    } catch { return false; } // A medição nunca deve bloquear a compra.
  }

  window.hmPixel = {
    origem() {
      try { return sessionStorage.getItem(originKey) || ''; } catch { return ''; }
    },
    preview() {
      track('ViewContent', { content_name: 'Prévia musical' });
    },
    checkout(key, cents) {
      if (checkoutKeys.has(key)) return;
      const data = { num_items: 1 };
      if (Number.isSafeInteger(cents) && cents > 0) {
        data.value = cents / 100;
        data.currency = 'BRL';
      }
      if (track('InitiateCheckout', data)) checkoutKeys.add(key);
    },
    purchase(receipt) {
      if (!consent || !started || !receipt) return;
      const { eventId, value, currency } = receipt;
      if (!/^[a-f0-9]{32}$/.test(eventId) || currency !== 'BRL' || !Number.isFinite(value) || value <= 0) return;

      // Um Pix pode ser confirmado na tela do QR e novamente na página de download.
      function record() {
        let previous;
        try { previous = JSON.parse(read(purchasesKey)); } catch { /* Dado inválido. */ }
        if (!Array.isArray(previous)) previous = [];
        if (sent.has(eventId) || previous.includes(eventId)) return;
        if (track('Purchase', { value, currency }, { eventID: eventId })) {
          sent.add(eventId);
          write(purchasesKey, JSON.stringify([...previous.slice(-99), eventId]));
        }
      }
      if (navigator.locks) navigator.locks.request(purchasesKey, record).catch(record);
      else record();
    },
  };

  choose(read(consentKey));
})();
