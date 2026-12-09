// ツールバーのアイコンを押した時の画面。右上の地球のボタンで、英語と日本語を切り替える(初期は英語)。
// 届いた招待(参加する/断る)、今一緒に聴いている人、前に参加した人(1人ずつ招待できる)、
// 自分の名前と使っているサービスの設定を表示する。
(function () {
  const SERVICE_NAMES = { apple: 'Apple Music', spotify: 'Spotify', ytm: 'YouTube Music', youtube: 'YouTube', none: '?' };
  const app = document.getElementById('app');
  let lang = 'en';
  const T = (k, ...a) => PcsI18n.t(lang, k, ...a);
  const person = (label, service) => (lang === 'ja' ? `${label}(${SERVICE_NAMES[service] || '?'})` : `${label} (${SERVICE_NAMES[service] || '?'})`);

  // 言語のメニュー
  const langBtn = document.getElementById('langBtn');
  const langMenu = document.getElementById('langMenu');
  function setMenu(open) {
    langMenu.classList.toggle('hidden', !open);
    langBtn.setAttribute('aria-expanded', String(open));
  }
  langBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    setMenu(langMenu.classList.contains('hidden'));
  });
  document.addEventListener('click', () => setMenu(false));
  langMenu.querySelectorAll('[data-lang]').forEach((b) =>
    b.addEventListener('click', async () => {
      lang = b.dataset.lang;
      setMenu(false);
      applyLang();
      await chrome.storage.local.set({ lang }); // 裏方と音楽ページの表示も同じ言語になる
      refresh(true);
    })
  );
  function applyLang() {
    document.documentElement.lang = lang;
    document.getElementById('brand').textContent = T('brand');
    document.getElementById('langLabel').textContent = lang === 'ja' ? '日本語' : 'EN';
    langBtn.setAttribute('aria-label', T('language'));
    langMenu.querySelectorAll('[data-lang]').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.lang === lang)));
  }

  function el(tag, attrs, children) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (k === 'onclick') e.addEventListener('click', v);
      else if (k === 'text') e.textContent = v;
      else e.setAttribute(k, v);
    }
    for (const c of children || []) if (c) e.appendChild(c);
    return e;
  }

  function send(msg) {
    return new Promise((resolve) => chrome.runtime.sendMessage(msg, (r) => resolve(chrome.runtime.lastError ? null : r)));
  }

  async function action(body) {
    await send({ type: 'action', body });
    setTimeout(refresh, 400);
  }

  function section(title, children) {
    return el('section', {}, [title ? el('h2', { text: title }) : null, ...children]);
  }

  const UPDATE_CMDS = {
    // 入れ直しのコマンド(更新係のタスクが Windows Defender に消されていても、これで直る)
    win: 'irm https://pc-status-relay.onrender.com/listen-install.ps1 | iex',
    mac: 'launchctl kickstart -k gui/$(id -u)/com.skeliy.listentogether.updater',
  };

  function copyButton(textToCopy) {
    const b = el('button', { class: 'copy', text: T('copy') });
    b.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(textToCopy);
        b.textContent = T('copied');
        setTimeout(() => (b.textContent = T('copy')), 1800);
      } catch (e) {}
    });
    return b;
  }

  let folderTimer = null;
  function updateSection(up) {
    const parts = [el('div', { class: 'name', text: T('updateAvailable', up.latest, up.current) })];
    if (up.install === 'agent') {
      parts.push(el('div', { class: 'muted small', text: T('updateAgent') }));
    } else {
      const cmd = UPDATE_CMDS[up.os] || UPDATE_CMDS.win;
      parts.push(el('div', { class: 'muted small', text: T('updateAuto') }));
      parts.push(el('div', { class: 'cmd' }, [el('code', { text: cmd }), copyButton(cmd)]));
      parts.push(el('div', { class: 'muted small', text: up.os === 'mac' ? T('updateWhereMac') : T('updateWhereWin') }));
      parts.push(el('div', { class: 'muted small', text: T('updateReloads') }));
      if (up.install !== 'command') {
        parts.push(el('div', { class: 'muted small', text: T('updateZip') }));
        parts.push(el('a', { class: 'link', href: up.zipUrl, target: '_blank', text: T('download') }));
      }
      // 画面を開いている間は、新しい版が入ったかを3秒ごとに確かめる(入ったら拡張機能が読み込み直す)
      if (!folderTimer) folderTimer = setInterval(() => send({ type: 'check-folder' }), 3000);
    }
    return el('section', { class: 'update' }, parts);
  }

  // 部屋のカードの絵(絵文字は使わない)
  const PERSON_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="8" r="4"/><path d="M4.5 21c0-4.1 3.4-7 7.5-7s7.5 2.9 7.5 7"/></svg>';
  const MUSIC_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 18V5l11-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="17" cy="16" r="3"/></svg>';
  function iconEl(svg, cls) {
    const s = el('span', { class: cls, 'aria-hidden': 'true' });
    s.innerHTML = svg;
    return s;
  }
  // 名前ごとに決まった色(同じ人はいつも同じ色)
  function colorOf(name) {
    let h = 0;
    for (const ch of String(name || '')) h = (h * 31 + ch.codePointAt(0)) % 360;
    return `hsl(${h}, 55%, 46%)`;
  }
  // 人のマーク + 名前 を1組にして、ホストを先頭に横に並べる。入りきらない時は「他2人」にまとめる
  function peopleRow(people) {
    const row = el('div', { class: 'people', title: people.map((m) => m.label + (m.host ? ` (${T('hostTag')})` : '')).join(T('sep')) });
    const chips = people.map((m) => {
      const av = iconEl(PERSON_ICON, 'av');
      av.style.background = colorOf(m.label);
      return el('span', { class: 'person' + (m.host ? ' host' : '') }, [
        av,
        el('span', { class: 'pname', text: m.label || '?' }),
        m.host ? el('span', { class: 'tag', text: T('hostTag') }) : null,
      ]);
    });
    chips.forEach((c) => row.appendChild(c));
    const more = el('span', { class: 'more' });
    // 画面に置かれてから、はみ出していれば右から順にまとめる
    requestAnimationFrame(() => {
      let shown = chips.length;
      while (row.scrollWidth > row.clientWidth + 1 && shown > 1) {
        shown--;
        chips[shown].remove();
        more.textContent = T('othersCount', chips.length - shown);
        if (!more.isConnected) row.appendChild(more);
      }
      // 1人だけでも入りきらない時は、名前を「…」で短くする
      if (row.scrollWidth > row.clientWidth + 1) chips[0].classList.add('shrink');
    });
    return row;
  }
  function musicRow(text, muted) {
    return el('div', { class: 'music' + (muted ? ' muted' : '') }, [iconEl(MUSIC_ICON, 'mi'), el('span', { class: 'mtext', text })]);
  }

  const GEAR_ICON = '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1.08-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1.08 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>';
  let lyricsAsking = null; // インストールの確認を出しているか(null はまだ決めていない)

  function lyricsSection(data) {
    const lyr = data.lyrics;
    const titleRow = (note, controls) =>
      el('div', { class: 'switch-row' }, [
        el('div', { class: 'grow' }, [el('div', { class: 'name', id: 'lyricsLabel', text: T('lyricsShow') }), note ? el('div', { class: 'muted small', text: note }) : null]),
        ...controls,
      ]);

    // インストールの最中
    if (!lyr.installed && lyr.installing) {
      return section(null, [
        titleRow(T('lyricsInstalling'), []),
        el('div', { class: 'row' }, [el('button', { text: T('lyricsShowGuide'), onclick: () => send({ type: 'lyrics-guide', mode: 'install' }) })]),
      ]);
    }

    // まだ入っていない人には、確認を出す(「今はしない」を押した人にも、小さな「入れる」ボタンをいつも出しておく)
    if (!lyr.installed) {
      if (lyricsAsking === null) lyricsAsking = lyr.askFirst;
      if (lyricsAsking) {
        return section(null, [
          el('div', { class: 'name', text: T('appAskTitle') }),
          el('ul', { class: 'feat muted small' }, [el('li', { text: T('appFeatVoice') }), el('li', { text: T('appFeatGame') }), el('li', { text: T('appFeatLyrics') })]),
          el('div', { class: 'muted small', text: T('appAskBody') }),
          el('div', { class: 'row' }, [
            el('button', { class: 'primary', text: T('lyricsYes'), onclick: () => send({ type: 'lyrics-guide', mode: 'install' }) }),
            el('button', { text: T('lyricsNo'), onclick: async () => { lyricsAsking = false; await send({ type: 'lyrics-dismiss' }); refresh(true); } }),
          ]),
        ]);
      }
      return section(null, [
        el('div', { class: 'switch-row' }, [
          el('div', { class: 'grow' }, [el('div', { class: 'name', text: T('appName') }), el('div', { class: 'muted small', text: T('appShort') })]),
          el('button', { class: 'primary', text: T('appInstall'), onclick: () => send({ type: 'lyrics-guide', mode: 'install' }) }),
        ]),
      ]);
    }

    const sw = el('button', {
      class: 'switch',
      type: 'button',
      role: 'switch',
      'aria-labelledby': 'lyricsLabel',
      'aria-checked': String(lyr.running && lyr.enabled),
      onclick: async () => {
        if (!lyr.installed) {
          lyricsAsking = true;
          return refresh(true);
        }
        const next = sw.getAttribute('aria-checked') !== 'true';
        sw.setAttribute('aria-checked', String(next));
        if (lyr.running) {
          await send({ type: 'lyrics-set-enabled', enabled: next });
          refresh(true);
        } else if (next) {
          send({ type: 'lyrics-guide', mode: 'start' });
        }
      },
    });
    const controls = [sw];
    if (lyr.installed) {
      const gear = el('button', {
        class: 'icon-btn',
        type: 'button',
        title: T('lyricsSettings'),
        'aria-label': T('lyricsSettings'),
        onclick: () => {
          send({ type: 'lyrics-open-settings' });
          setTimeout(() => window.close(), 150);
        },
      });
      gear.innerHTML = GEAR_ICON;
      controls.unshift(gear);
    }
    return section(null, [titleRow(lyr.installed && !lyr.running ? T('lyricsNotRunning') : null, controls)]);
  }

  // 通話・ゲームの通知(アプリが動いている時)
  let notifyGuideOpen = false;
  function notifySection(lyr) {
    const n = lyr.notify;
    if (lyr.notifyOld) return section(T('notifyTitle'), [el('div', { class: 'muted small', text: T('notifyUpdating') })]);
    const row = (key, label, help, on, kind) => {
      const sw = el('button', { class: 'switch', type: 'button', role: 'switch', 'aria-checked': String(on), 'aria-label': label });
      sw.addEventListener('click', async () => {
        const next = sw.getAttribute('aria-checked') !== 'true';
        sw.setAttribute('aria-checked', String(next));
        if (key === 'voice' && next && !lyr.notifyGuideSeen) notifyGuideOpen = true; // はじめてオンにした時は案内を出す
        await send({ type: 'notify-set', [key]: next });
        refresh(true);
      });
      const test = el('button', { class: 'small-btn', type: 'button', text: T('notifyTest'), onclick: () => send({ type: 'notify-test', kind }) });
      return el('div', { class: 'nrow' }, [
        el('div', { class: 'switch-row' }, [el('div', { class: 'grow' }, [el('div', { class: 'name', text: label }), el('div', { class: 'muted small', text: help })]), test, sw]),
      ]);
    };
    const parts = [];
    let state = n.relay === false ? T('notifyOffline') : n.approved ? T('notifyApproved', (n.me && n.me.name) || '?') : T('notifyWaiting');
    parts.push(el('div', { class: 'muted small' + (n.approved && n.relay !== false ? '' : ' warn'), text: state }));
    parts.push(row('voice', T('notifyVoice'), T('notifyVoiceHelp'), n.voice, 'voice'));
    if (notifyGuideOpen) {
      parts.push(
        el('div', { class: 'guide' }, [
          el('div', { class: 'name', text: T('notifyGuideTitle') }),
          el('ul', { class: 'feat small' }, [el('li', { text: T('notifyGuide1') }), el('li', { text: T('notifyGuide2') }), el('li', { text: T('notifyGuide3') })]),
          el('div', { class: 'row' }, [
            el('button', { class: 'primary', text: T('notifyTryTest'), onclick: () => send({ type: 'notify-test', kind: 'voice' }) }),
            el('button', { text: T('notifyGuideOk'), onclick: async () => { notifyGuideOpen = false; await send({ type: 'notify-guide-seen' }); refresh(true); } }),
          ]),
        ])
      );
    }
    parts.push(row('game', T('notifyGame'), T('notifyGameHelp'), n.game, 'game'));
    parts.push(messageRow(n));
    return section(T('notifyTitle'), parts);
  }

  // 「〜をプレイ中」の代わりに、自分で書いた一言を友達に送る(ゲームの通知と同じ見た目で届く)
  let customDraft = ''; // 画面を描き直しても、書きかけの文が消えないように
  let customStatus = null; // { text, warn }
  function messageRow(n) {
    const input = el('input', { type: 'text', maxlength: '80', placeholder: T('customPlaceholder'), 'aria-label': T('customTitle') });
    input.value = customDraft;
    const btn = el('button', { class: 'primary', type: 'button', text: T('customSend') });
    const status = el('div', { class: 'muted small' + (customStatus && customStatus.warn ? ' warn' : ''), text: customStatus ? customStatus.text : '' });
    const sync = () => {
      btn.disabled = !n.approved || !input.value.trim();
    };
    input.addEventListener('input', () => {
      customDraft = input.value;
      sync();
    });
    const go = async () => {
      const text = input.value.trim();
      if (!text || !n.approved) return;
      btn.disabled = true;
      const r = await send({ type: 'notify-custom', text });
      if (r && r.ok) {
        customDraft = '';
        input.value = '';
        customStatus = { text: T('customSent', r.sent || 0), warn: false };
      } else {
        const err = (r && r.error) || 'failed';
        customStatus = {
          text: err === 'too-soon' ? T('customTooSoon', (r && r.retryAfter) || 30) : err === 'not-approved' ? T('customNotApproved') : T('customFailed'),
          warn: true,
        };
      }
      status.textContent = customStatus.text;
      status.className = 'muted small' + (customStatus.warn ? ' warn' : '');
      sync();
    };
    btn.addEventListener('click', go);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) go(); // 日本語の変換を決める Enter では送らない
    });
    sync();
    return el('div', { class: 'nrow' }, [
      el('div', { class: 'name', text: T('customTitle') }),
      el('div', { class: 'muted small', text: n.approved ? T('customHelp') : T('customNotApproved') }),
      el('div', { class: 'msgrow' }, [input, btn]),
      status,
    ]);
  }

  function render(data) {
    app.textContent = '';
    if (!data) {
      app.appendChild(section(null, [el('div', { class: 'empty', text: T('noBackground') })]));
      return;
    }
    document.getElementById('ver').textContent = 'v' + data.version;
    const ui = data.ui;
    if (ui.lang && ui.lang !== lang) {
      lang = PcsI18n.norm(ui.lang);
      applyLang();
    }
    const room = ui.room;

    // 新しい版(アイコンの画面を開くたびに確かめる)
    const up = data.update;
    const verEl = document.getElementById('ver');
    verEl.classList.toggle('new', !!(up && up.available));
    verEl.title = up && up.latest && !up.available ? T('upToDate') : '';
    if (up && up.available) app.appendChild(updateSection(up));

    if (ui.notice) app.appendChild(section(null, [el('div', { class: 'notice', text: PcsI18n.fmt(lang, ui.notice) })]));

    // 届いた招待
    if (ui.invites.length || ui.incoming.length) {
      const list = [];
      for (const inv of ui.invites) {
        list.push(
          el('div', { class: 'invite' }, [
            el('div', { text: T('inviteFrom', inv.fromLabel).replace(/^🎵 /, '') }),
            el('div', { class: 'muted', text: T('roomOf', inv.owner) }),
            el('div', { class: 'row' }, [
              el('button', { class: 'primary', text: T('join'), onclick: () => action({ action: 'accept-invite', code: inv.code }) }),
              el('button', { text: T('decline'), onclick: () => action({ action: 'decline-invite', code: inv.code }) }),
            ]),
          ])
        );
      }
      for (const req of ui.incoming) {
        list.push(
          el('div', { class: 'invite' }, [
            el('div', { text: T('requestShort', req.label) }),
            el('div', { class: 'row' }, [
              el('button', { class: 'primary', text: T('allow'), onclick: () => action({ action: 'accept', sessionId: req.sessionId }) }),
              el('button', { text: T('deny'), onclick: () => action({ action: 'decline', sessionId: req.sessionId }) }),
            ]),
          ])
        );
      }
      app.appendChild(section(T('invitesTitle'), list));
    }

    // 前に入った部屋(通行証がある部屋)。開いていれば「参加する」で途中から入れる
    const joinable = (data.rooms || []).filter((r) => !(room && r.current));
    if (joinable.length) {
      app.appendChild(
        section(
          T('roomsTitle'),
          joinable.map((r) => {
            // 部屋の名前は出さない。だれが聴いているか(人のマーク)と、何が流れているか(音符のマーク)を出す
            let musicText;
            let musicMuted = true;
            if (!r.known) musicText = T('checking');
            else if (!r.open) musicText = r.canHost ? T('roomClosedCanHost') : T('roomClosedNow');
            else if (r.playing) {
              musicText = r.playing.title ? (r.playing.artist ? `${r.playing.title} — ${r.playing.artist}` : r.playing.title) : '?';
              musicMuted = false;
            } else musicText = T('nobodyPlaying');
            // ホストを先頭に、ほかの人を右へ並べる(開いていない部屋は、その部屋の人だけ)
            let people = r.open && (r.members || []).length ? r.members.slice() : [{ label: r.owner, host: false }];
            people.sort((a, b) => (b.host ? 1 : 0) - (a.host ? 1 : 0));
            // 1行目: 人(横幅いっぱい使う) / 2行目: 曲と、参加するボタン
            return el('div', { class: 'roomrow stack' + (r.open && r.playing ? ' live' : '') }, [
              peopleRow(people),
              el('div', { class: 'rowline' }, [
                musicRow(musicText, musicMuted),
              // 開いていれば「参加する」、閉じていれば「ホストする」(だれかが先にホストしていたら、自動で参加になる)
              r.open || r.canHost
                ? el('button', {
                    class: 'primary',
                    text: r.open ? T('join') : T('host'),
                    onclick: (e) => {
                      e.target.disabled = true;
                      // 通行証の部屋は「ホストする/参加する」、一緒に聴いた人の部屋は友達として入る
                      action({ action: r.friend && !r.pass ? 'join-friend' : 'host', room: r.room });
                    },
                  })
                : null,
              ]),
            ]);
          })
        )
      );
    }

    // 今一緒に聴いている人
    if (room) {
      const rows = (room.members || []).map((m) =>
        el('div', { class: 'row' }, [
          el('span', { class: 'dot on' }),
          el('span', { class: 'name', text: m.id === room.you ? m.label + T('youSuffix') : m.label }),
          m.host || m.id === room.host ? el('span', { class: 'tag', text: T('hostTag') }) : null,
          el('span', { class: 'svc', text: SERVICE_NAMES[m.service] || '' }),
        ])
      );
      const head = T('roomOf', room.owner || '') + (ui.connected ? '' : T('connectingSuffix'));
      const buttons = [];
      if (room.role === 'self') {
        if ((room.members || []).length > 1) buttons.push(el('button', { text: T('endAll'), onclick: () => action({ action: 'end-self' }) }));
      } else if (ui.mode === 'guest') buttons.push(el('button', { text: T('leave'), onclick: () => action({ action: 'leave' }) }));
      else if ((room.members || []).length > 1) {
        buttons.push(el('button', { text: room.role === 'owner' ? T('endAll') : T('leave'), onclick: () => action({ action: 'stop' }) }));
      }
      app.appendChild(
        section(head, [
          ...(rows.length ? rows : [el('div', { class: 'empty', text: data.musicTabOpen ? T('connectingShort') : T('openMusic') })]),
          buttons.length ? el('div', { class: 'row' }, buttons) : null,
        ])
      );
      // 前に参加した人(今いない人)に、1人ずつ招待を送る
      const known = room.known || [];
      if (known.length) {
        app.appendChild(
          section(
            T('previous'),
            known.map((k) =>
              el('div', { class: 'row' }, [
                el('span', { class: 'dot' + (k.online ? ' on' : ''), title: k.online ? T('online') : T('offline') }),
                el('span', { class: 'name', text: k.label }),
                el('span', { class: 'svc', text: SERVICE_NAMES[k.service] || '' }),
                el('button', { class: 'primary', text: T('invite'), onclick: (e) => { e.target.disabled = true; action({ action: 'invite', target: k.key }); } }),
              ])
            )
          )
        );
      }
    } else if (!ui.invites.length && !joinable.length) {
      app.appendChild(
        section(null, [
          el('div', {
            class: 'empty',
            text: data.hasAgent
              ? T('notConnectedAgent')
              : T('notJoined'),
          }),
        ])
      );
    }

    // 歌詞オーバーレイ
    if (data.lyrics && data.lyrics.supported) {
      if (data.lyrics.running && (data.lyrics.notify || data.lyrics.notifyOld)) app.appendChild(notifySection(data.lyrics));
      else if (data.lyrics.installed && !data.lyrics.running && !data.lyrics.installing) {
        // アプリは入っているが動いていない: 通知のスイッチはアプリが動いている時だけ使えるので、起動のボタンを出す
        app.appendChild(
          section(T('notifyTitle'), [
            el('div', { class: 'muted small', text: T('notifyNeedsApp') }),
            el('div', { class: 'row' }, [el('button', { class: 'primary', text: T('notifyStartApp'), onclick: () => send({ type: 'lyrics-guide', mode: 'start' }) })]),
          ])
        );
      }
      app.appendChild(lyricsSection(data));
    }

    // 自分の名前とサービス。同じPCでエージェントが動いていても、ブラウザのプロフィールごとに変えられるようにする
    const name = el('input', { type: 'text', maxlength: '40', value: (data.client && data.client.label) || '' });
    const svc = el('select', {}, Object.entries(SERVICE_NAMES).filter(([k]) => k !== 'none').map(([k, v]) => {
      const o = el('option', { value: k, text: v });
      if (data.client && data.client.service === k) o.selected = true;
      return o;
    }));
    const save = el('button', {
      text: T('save'),
      onclick: async () => {
        save.disabled = true;
        await send({ type: 'set-profile', label: name.value.trim(), service: svc.value });
        save.textContent = T('saved');
        setTimeout(refresh, 600);
      },
    });
    app.appendChild(section(T('yourSettings'), [el('label', { text: T('nameLabel') }), name, el('label', { text: T('serviceLabel') }), svc, el('div', { class: 'row' }, [save])]));

    // うまく動かない時に送ってもらう情報(最近の記録と今の状態。鍵やパスワードは入らない)
    const dbg = el('button', { text: T('copyDebug') });
    const dbgNote = el('div', { class: 'muted small' });
    dbg.addEventListener('click', async () => {
      const r = await send({ type: 'debug-info' });
      if (!r || !r.ok) return;
      try {
        await navigator.clipboard.writeText(r.text);
        dbgNote.textContent = T('copyDebugDone');
      } catch (e) {
        dbgNote.textContent = '';
      }
    });
    app.appendChild(section(null, [el('div', { class: 'row' }, [dbg]), dbgNote]));
  }

  async function refresh(force) {
    // 名前などを入力している最中は、画面を描き直さない(入力が消えてしまうため)
    const active = document.activeElement;
    if (!force && active && (active.tagName === 'INPUT' || active.tagName === 'SELECT')) return;
    const r = await send({ type: 'popup-state' });
    render(r && r.ok ? r.data : null);
  }

  chrome.storage.local.get('lang', (st) => {
    lang = PcsI18n.norm(st && st.lang);
    applyLang();
    refresh(true);
  });
  setInterval(() => refresh(false), 2000);
})();
