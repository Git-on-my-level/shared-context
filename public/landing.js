(() => {
  'use strict';

  // The film is a pure function of time: draw(t) places everything, so playing, seeking and reduced motion share one path.
  // A virtual camera projects world coordinates to screen pixels. Nodes and text are sized in pixels, so they stay legible at any zoom.

  /* Timeline, in seconds. */
  const STARTS = [0, 3.2, 7.7, 12.4, 17.8];
  const MOVES = [0, 1.9, 2, 2.9, 2.9]; // how long the camera takes to reach each scene
  const STILLS = [3, 7.6, 12.3, 17.7, 23.6];
  const RESET = 24;
  const END = 25.6;
  const ALWAYS = -9;
  /** A moment, as seconds into a scene (scenes count from 1, like the captions). */
  const at = (scene, seconds) => STARTS[scene - 1] + seconds;

  /* Cast. Links read person > agent > circle, everywhere. `in` is when each one enters. */
  const CIRCLES = {
    family: { title: ['Family'], hint: 'doctors, records', in: ALWAYS },
    japan: { title: ['Japan', 'Trip'], hint: 'flights, hotels', in: at(4, 1.2) },
    startup: { title: ['Startup'], hint: 'roadmap, specs', in: at(4, 1.35) },
    house: { title: ['House', 'Reno'], hint: 'quotes, budget', in: at(4, 1.5) },
    book: { title: ['Book', 'Club'], hint: 'reading list', in: at(5, 0.6) },
    side: { title: ['Side', 'Project'], hint: 'ideas', in: at(5, 0.85) },
  };
  // Everyone but you has a portrait at /img/avatars/<id>.jpg.
  const PEOPLE = {
    you: { name: 'You', in: ALWAYS },
    alex: { name: 'Alex', in: at(3, 0.6) },
    maya: { name: 'Maya', in: at(4, 1.5) },
    sam: { name: 'Sam', in: at(4, 1.6) },
    priya: { name: 'Priya', in: at(4, 1.65) },
    devon: { name: 'Devon', in: at(4, 1.75) },
    elena: { name: 'Elena', in: at(4, 1.8) },
    kai: { name: 'Kai', in: at(4, 1.9) },
    nora: { name: 'Nora', in: at(5, 0.95) },
    omar: { name: 'Omar', in: at(5, 1.2) },
  };
  const AGENTS = {
    youClaude: { of: 'you', kind: 'Claude', to: ['family', 'japan', 'book'], in: at(2, 0.6) },
    youChatgpt: { of: 'you', kind: 'ChatGPT', to: ['family'], in: at(2, 0.72) },
    youCursor: { of: 'you', kind: 'Cursor', to: ['family', 'startup', 'house'], in: at(2, 0.84) },
    alexChatgpt: { of: 'alex', kind: 'ChatGPT', to: ['family', 'japan'], in: at(3, 1.1) },
    alexGemini: { of: 'alex', kind: 'Gemini', to: ['family', 'house'], in: at(3, 1.22) },
    mayaClaude: { of: 'maya', kind: 'Claude', to: ['japan'], in: at(4, 1.8) },
    mayaPerplexity: { of: 'maya', kind: 'Perplexity', to: ['japan'], in: at(4, 1.9) },
    samChatgpt: { of: 'sam', kind: 'ChatGPT', to: ['japan'], in: at(4, 1.95) },
    priyaCopilot: { of: 'priya', kind: 'Copilot', to: ['startup'], in: at(4, 2) },
    devonCodex: { of: 'devon', kind: 'Codex', to: ['startup'], in: at(4, 2.1) },
    elenaGemini: { of: 'elena', kind: 'Gemini', to: ['house'], in: at(4, 2.15) },
    kaiCursor: { of: 'kai', kind: 'Cursor', to: ['startup'], in: at(4, 2.25) },
    kaiClaude: { of: 'kai', kind: 'Claude', to: ['side'], in: at(5, 1.1) },
    noraClaude: { of: 'nora', kind: 'Claude', to: ['book'], in: at(5, 1.3) },
    omarChatgpt: { of: 'omar', kind: 'ChatGPT', to: ['side'], in: at(5, 1.4) },
  };
  // ChatGPT and Codex share the OpenAI mark; every other agent has a symbol of its own in landing.html.
  const LOGOS = { ChatGPT: 'openai', Codex: 'openai' };

  // One agent writes to a circle, then others connected to that same circle read it.
  const TRAFFIC = [
    [at(2, 1.9), 'family', 'youClaude', ['youChatgpt', 'youCursor']],
    [at(3, 2.1), 'family', 'alexChatgpt', ['youClaude', 'alexGemini']],
    [at(4, 2.8), 'japan', 'mayaPerplexity', ['samChatgpt', 'youClaude']],
    [at(4, 3.15), 'startup', 'priyaCopilot', ['devonCodex', 'youCursor']],
    [at(4, 3.5), 'house', 'elenaGemini', ['alexGemini']],
    [at(5, 1.2), 'family', 'youChatgpt', ['alexChatgpt', 'alexGemini']],
    [at(5, 2.25), 'book', 'noraClaude', ['youClaude']],
    [at(5, 2.55), 'side', 'omarChatgpt', ['kaiClaude']],
  ];
  const TRAVEL = 1.5; // a dot's whole glide, most of it spent settling
  const LAND = 0.75; // when it visibly touches down
  const packets = {};
  const arrivals = {}; // when each circle is written to
  const active = {}; // when each agent writes or reads
  const push = (map, key, value) => (map[key] ??= []).push(value);
  for (const [start, circle, writer, readers] of TRAFFIC) {
    push(packets, `${writer}-${circle}`, { start, read: false });
    push(active, writer, start - 0.2);
    push(arrivals, circle, start + LAND);
    readers.forEach((reader, i) => {
      const leaves = start + LAND + 0.55 + i * 0.25;
      push(packets, `${reader}-${circle}`, { start: leaves, read: true });
      push(active, reader, leaves + LAND * 0.7);
    });
  }

  // What Family holds. The third row lands when Claude's dot does.
  const NOTES = [
    { text: 'Dr. Osei', in: 0.5, icon: 'M0-4.6a2.3 2.3 0 1 1 0 4.6a2.3 2.3 0 1 1 0-4.6M-4.3 5c.4-2.1 2.1-3.2 4.3-3.2s3.9 1.1 4.3 3.2' },
    { text: 'vaccines.pdf', in: 0.9, icon: 'M-3.6-5h4.4l2.8 2.8v7.2h-7.2zM.8-5v2.8h2.8M-1.5 1h3M-1.5 3h3' },
    { text: 'Checkup, Mar 12', in: arrivals.family[0], icon: 'M-3.5-3.8h7a1.2 1.2 0 0 1 1.2 1.2v6.2a1.2 1.2 0 0 1-1.2 1.2h-7a1.2 1.2 0 0 1-1.2-1.2v-6.2a1.2 1.2 0 0 1 1.2-1.2M-2.3-5.2v2.4M2.3-5.2v2.4M-1.9.9l1.4 1.4L2-.4' },
  ];

  /* One composition in two proportions. Circles are [x, y, r]; cams are [x, y, width, height, node scale, roll], one per scene.
     The tall camera starts rolled, so the first scenes run corner to corner on a phone, and levels out as it pulls back. */
  const WIDE = {
    circles: { family: [0, 0, 66], japan: [400, -135, 62], startup: [-400, 140, 66], house: [400, 145, 62], book: [-420, -190, 48], side: [-30, 235, 48] },
    people: { you: [-195, 0], alex: [195, 0], maya: [560, -165], sam: [532, -50], priya: [-565, 90], devon: [-565, 190], kai: [-255, 210], elena: [560, 145], nora: [-565, -200], omar: [118, 250] },
    agents: {
      youClaude: [-135, -46], youChatgpt: [-135, 0], youCursor: [-135, 46], alexChatgpt: [135, -30], alexGemini: [135, 30],
      mayaClaude: [502, -195], mayaPerplexity: [502, -145], samChatgpt: [478, -78], priyaCopilot: [-503, 104], devonCodex: [-503, 174], kaiCursor: [-308, 186],
      kaiClaude: [-188, 226], elenaGemini: [502, 145], noraClaude: [-505, -195], omarChatgpt: [62, 245],
    },
    bends: {
      'youClaude-japan': [[-60, -150], [180, -165]], 'youClaude-book': [[-190, -130], [-280, -180]],
      'youCursor-startup': [[-180, 105], [-260, 135]], 'youCursor-house': [[-60, 150], [180, 170]],
      'alexChatgpt-japan': [[180, -90], [270, -130]], 'alexGemini-house': [[180, 95], [270, 140]],
    },
    near: [-132, 0],
    cams: [[-44, 0, 250, 188, 1.55, 0], [-71, 0, 340, 198, 1.45, 0], [0, 0, 460, 214, 1.35, 0], [0, 6, 1250, 430, 1, 0], [0, 20, 1270, 552, 0.94, 0]],
    full: 1000, // below this width, nodes shrink too
    names: 1.3, // the smallest zoom that still shows agent names, then circle hints, then Family's rows
    hints: 0.935,
    notes: 1.35,
  };
  const TALL = {
    circles: { family: [0, 0, 40], japan: [72, -108, 35], startup: [-74, 110, 37], house: [74, 110, 35], book: [-74, -116, 31], side: [2, 174, 30] },
    people: { you: [-100, 0], alex: [100, 0], maya: [156, -142], sam: [156, -82], priya: [-158, 80], devon: [-158, 136], kai: [-80, 188], elena: [156, 110], nora: [-156, -118], omar: [80, 186] },
    agents: {
      youClaude: [-67, -33], youChatgpt: [-65, 0], youCursor: [-67, 33], alexChatgpt: [67, -18], alexGemini: [67, 18],
      mayaClaude: [124, -154], mayaPerplexity: [125, -126], samChatgpt: [127, -88], priyaCopilot: [-130, 90], devonCodex: [-130, 130], kaiCursor: [-94, 163],
      kaiClaude: [-50, 182], elenaGemini: [128, 110], noraClaude: [-126, -118], omarChatgpt: [53, 178],
    },
    bends: {
      'youClaude-japan': [[-45, -72], [-5, -100]], 'youClaude-book': [[-64, -50], [-70, -66]],
      'youCursor-startup': [[-64, 48], [-70, 60]], 'youCursor-house': [[-45, 74], [-5, 102]],
      'alexChatgpt-japan': [[64, -40], [70, -58]], 'alexGemini-house': [[64, 40], [70, 58]],
    },
    near: [-64, 14],
    cams: [[0, 11, 104, 118, 1.35, -45], [-18, 21, 136, 142, 1.2, -45], [0, 1, 170, 178, 1, -45], [0, 16, 362, 376, 0.68, 0], [0, 20, 374, 398, 0.62, 0]],
    full: 340,
    names: 1.6,
    hints: Infinity,
    notes: 1.6,
  };

  /* Math */
  const clamp = (v, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, v));
  const lerp = (a, b, k) => a + (b - a) * k;
  const mix = (a, b, k) => [lerp(a[0], b[0], k), lerp(a[1], b[1], k)];
  /** Fast smooth start, long calm settle: cubic-bezier(0.16, 1, 0.3, 1). Everything that enters or travels uses it. */
  const ease = (k) => (1 - 2 ** (-10 * clamp(k))) / (1 - 2 ** -10);
  const inOut = (k) => ((k = clamp(k)), k < 0.5 ? 4 * k * k * k : 1 - (-2 * k + 2) ** 3 / 2);
  const glide = (k) => ((k = clamp(k)), k * k * (3 - 2 * k));
  /** Quick to leave, slow to arrive: the camera's easing. */
  const cruise = (k) => inOut(1 - (1 - clamp(k)) ** 1.45);
  const span = (t, start, length) => clamp((t - start) / length);
  /** On for `length` seconds after each start, with soft edges. */
  const during = (t, starts = [], length) => Math.max(0, ...starts.map((start) => glide(span(t, start, 0.2)) * (1 - glide(span(t, start + length, 0.5)))));
  /** Point on a cubic curve. */
  const along = ([a, b, c, d], k) => {
    const j = 1 - k, w = [j * j * j, 3 * j * j * k, 3 * j * k * k, k * k * k];
    return [0, 1].map((i) => a[i] * w[0] + b[i] * w[1] + c[i] * w[2] + d[i] * w[3]);
  };
  const unit = ([x, y]) => ((d) => [x / d, y / d])(Math.hypot(x, y) || 1);
  const n = (v) => Math.round(v * 100) / 100;
  const path = (c) => `M${n(c[0][0])} ${n(c[0][1])}C${c.slice(1).map((p) => `${n(p[0])} ${n(p[1])}`).join(' ')}`;

  /* SVG */
  const $ = (id) => document.getElementById(id);
  const film = $('film');
  const make = (tag, attrs, parent = film) => {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
    node.last = {};
    set(node, attrs);
    parent.append(node);
    return node;
  };
  function set(node, attrs) {
    for (const key in attrs) {
      const value = typeof attrs[key] === 'number' ? n(attrs[key]) : attrs[key];
      if (node.last[key] === value) continue;
      node.last[key] = value;
      node.setAttribute(key, value);
    }
  }
  const text = (cls, value, parent) => {
    const node = make('text', { class: cls }, parent);
    node.textContent = value;
    return node;
  };
  const layer = () => make('g', {});
  const [tethers, links, discs, dots, agents, people] = Array.from({ length: 6 }, layer);
  /** A surface and the green edge that fades in over it while it is active. */
  const card = (tag, attrs, parent) => ['card', 'lit'].map((cls) => make(tag, { class: cls, ...attrs }, parent));

  const circleViews = Object.entries(CIRCLES).map(([id, circle]) => {
    const g = make('g', { class: 'circle' }, discs);
    return {
      id, circle, g,
      faces: card('circle', {}, g),
      one: text('title', circle.title.join(' '), g),
      two: circle.title.length > 1 ? circle.title.map((word) => text('title', word, g)) : null,
      hint: text('hint', circle.hint, g),
    };
  });
  const byId = Object.fromEntries(circleViews.map((view) => [view.id, view]));
  const notesLayer = make('g', {}, byId.family.g);
  const noteViews = NOTES.map((note) => {
    const g = make('g', { class: 'row' }, notesLayer);
    const label = text('', note.text, g);
    set(label, { 'font-size': 12, y: 4.2 });
    return { note, g, label, rule: make('line', {}, g), icon: make('path', { d: note.icon }, g) };
  });
  const noteWidth = Math.max(...noteViews.map(({ label }) => label.getComputedTextLength())) + 18;
  const tetherViews = Object.entries(AGENTS).map(([id, agent]) => ({ id, agent, line: make('line', { class: 'wire' }, tethers) }));
  const ownLine = make('line', { class: 'wire' }, tethers);
  const linkViews = Object.entries(AGENTS).flatMap(([id, agent]) =>
    agent.to.map((circle) => ({
      id, circle, key: `${id}-${circle}`,
      start: Math.max(agent.in + 0.35, CIRCLES[circle].in + 0.45),
      base: make('path', { class: 'wire', pathLength: 100 }, links),
      lit: make('path', { class: 'wire-lit' }, links),
      dot: make('circle', { class: 'dot', r: 3.25 }, dots),
    })),
  );
  const agentViews = Object.entries(AGENTS).map(([id, agent]) => {
    const g = make('g', {}, agents);
    const body = make('g', {}, g);
    const [, lit] = card('rect', { x: -13, y: -13, width: 26, height: 26, rx: 7 }, body);
    make('use', { class: 'logo', href: `#logo-${LOGOS[agent.kind] ?? agent.kind.toLowerCase()}`, x: -8, y: -8, width: 16, height: 16 }, body);
    return { id, agent, g, body, lit, label: text('agent-name', agent.kind, g) };
  });
  const personViews = Object.entries(PEOPLE).map(([id, person]) => {
    const g = make('g', {}, people);
    const body = make('g', {}, g);
    if (id === 'you') {
      make('circle', { class: 'you', r: 20 }, body);
      make('path', { class: 'you-figure', 'clip-path': 'url(#face)', d: 'M0-10.5a6 6 0 1 1 0 12a6 6 0 1 1 0-12M-12 20c0-9.5 4.5-15 12-15s12 5.5 12 15z' }, body);
    } else {
      make('circle', { class: 'frame', r: 20 }, body);
      make('image', { href: `/img/avatars/${id}.jpg`, 'clip-path': 'url(#face)', preserveAspectRatio: 'xMidYMid slice', x: -18, y: -18, width: 36, height: 36 }, body);
    }
    return { id, person, g, body, label: text('name', person.name, g) };
  });

  /* Camera */
  let width = 0, height = 0, plan = WIDE;
  const place = (scene) => {
    const [x, y, w, h, node, roll] = plan.cams[scene];
    const top = plan === WIDE ? 62 : 58, bottom = 42;
    return { x, y, s: Math.min(width / w, (height - top - bottom) / h), node: node * clamp(width / plan.full, 0.8, 1), roll, mid: (top + height - bottom) / 2 };
  };
  const camera = (t) => {
    const back = t >= RESET, scene = sceneAt(t);
    const ends = back ? [4, 0] : [Math.max(0, scene - 1), scene];
    const [from, to] = ends.map(place);
    const k = back ? inOut(span(t, RESET, END - RESET)) : MOVES[scene] ? cruise(span(t, STARTS[scene], MOVES[scene])) : 1;
    const fit = Math.exp(lerp(Math.log(from.s), Math.log(to.s), k));
    // Pan in step with the zoom so the view travels in a straight line on screen.
    const pan = Math.abs(from.s - to.s) < 0.001 ? k : (1 / fit - 1 / from.s) / (1 / to.s - 1 / from.s);
    // Small print is either on or off once a scene settles, never left half faded.
    const fits = (smallest) => lerp(...[from, to].map((view) => (view.s >= smallest ? 1 : 0)), k);
    return { fits, x: lerp(from.x, to.x, pan), y: lerp(from.y, to.y, pan), s: fit, node: lerp(from.node, to.node, k), roll: (lerp(from.roll, to.roll, k) * Math.PI) / 180, mid: to.mid };
  };
  const sceneAt = (t) => STARTS.findLastIndex((start) => t >= start);

  /* Draw one frame. A still frame has every arrival settled and nothing in flight. */
  function draw(t, still = false) {
    if (!width) return;
    const cam = camera(t);
    const cos = Math.cos(cam.roll), sin = Math.sin(cam.roll);
    const project = ([x, y]) => [width / 2 + (x * cos - y * sin - cam.x) * cam.s, cam.mid + (x * sin + y * cos - cam.y) * cam.s];
    const leave = 1 - glide(span(t, RESET, 0.6));
    const fade = (start, length = 0.45) => (start < 0 ? 1 : glide(span(t, start, length)) * leave);
    const settle = (start, length = 1.1) => (start < 0 ? 1 : ease(span(t, start, length)));
    const lit = (starts, length) => (still ? 0 : during(t, starts, length) * leave);
    const move = ([x, y]) => `translate(${n(x)} ${n(y)})`;

    const spots = {};
    const away = t < RESET ? cruise(span(t, STARTS[1], MOVES[1])) : 1 - inOut(span(t, RESET, END - RESET));
    for (const id in PEOPLE) {
      const home = plan.people[id];
      if (id === 'you') spots[id] = project(mix(plan.near, home, away));
      else {
        const spot = project(home);
        spots[id] = [spot[0], spot[1] + (1 - settle(PEOPLE[id].in)) * 10];
      }
    }
    for (const id in AGENTS) spots[id] = mix(spots[AGENTS[id].of], project(plan.agents[id]), settle(AGENTS[id].in, 1.2));

    for (const view of circleViews) {
      const { id, circle } = view;
      const [x, y, size] = plan.circles[id];
      const r = size * cam.s * lerp(0.94, 1, settle(circle.in));
      view.r = r;
      view.at = project([x, y]);
      set(view.g, { transform: move(view.at), opacity: fade(circle.in) });
      for (const face of view.faces) set(face, { r });
      set(view.faces[1], { opacity: lit(arrivals[id], 0.7) });

      const open = id === 'family' ? clamp(cam.fits(plan.notes) * 2.5 - 1.5) : 0;
      const big = clamp(r * 0.13, plan === WIDE ? 13.5 : 11.5, 22);
      // Title and rows sit centered as one block, and make room when the third row lands.
      const zoom = clamp(r / 120, 0.875, 1.32), pitch = clamp(r * 0.27, 21, 40);
      const heading = big * 0.35 - (settle(NOTES[2].in - 0.1, 0.9) * leave + 2) * pitch * 0.5;
      const stacked = view.two && size * place(4).s < 49;
      const hint = stacked ? 0 : cam.fits(plan.hints) * (1 - open);
      set(view.one, { 'font-size': big, y: lerp(big * 0.35 - clamp(hint * 2) * 7, heading, clamp(open * 2) * settle(NOTES[0].in - 0.15, 0.9) * leave), opacity: stacked ? 0 : 1 });
      view.two?.forEach((line, i) => set(line, { 'font-size': big, y: big * (i ? 0.95 : -0.2), opacity: stacked ? 1 : 0 }));
      set(view.hint, { 'font-size': 11, y: 14, opacity: hint });
      if (id !== 'family') continue;
      set(notesLayer, { opacity: clamp(open * 2 - 1) });
      // Every row is as wide as the longest, and wider where the circle has room, so they read as one short list.
      const half = clamp((r * 0.64) / zoom, noteWidth / 2, noteWidth / 2 + 24);
      noteViews.forEach(({ note, g, label, rule, icon }, i) => {
        set(rule, { x1: -half, x2: half, y1: -pitch / zoom / 2, y2: -pitch / zoom / 2 });
        set(icon, { transform: `translate(${n(5 - half)} 0)` });
        set(label, { x: 18 - half });
        const row = heading - big * 0.35 + (i + 1) * pitch + 2 + (1 - settle(note.in, 0.9)) * 6;
        set(g, { transform: `translate(0 ${n(row)}) scale(${zoom.toFixed(4)})`, opacity: fade(note.in) });
      });
    }

    for (const { id, agent, line } of tetherViews) {
      const [x1, y1] = spots[agent.of], [x2, y2] = spots[id];
      set(line, { x1, y1, x2, y2, opacity: fade(agent.in) });
    }
    {
      const { at: [cx, cy], r } = byId.family, [x1, y1] = spots.you;
      const [dx, dy] = unit([x1 - cx, y1 - cy]);
      set(ownLine, { x1, y1, x2: cx + dx * r, y2: cy + dy * r, opacity: 1 - away });
    }

    for (const link of linkViews) {
      const { at: hub, r } = byId[link.circle];
      const from = spots[link.id];
      let bend = plan.bends[link.key]?.map(project), end;
      if (bend) {
        const [ux, uy] = unit([bend[1][0] - hub[0], bend[1][1] - hub[1]]);
        end = [hub[0] + ux * r, hub[1] + uy * r];
      } else {
        // Leave the agent leaning toward the world's x axis, and meet the circle square to its edge.
        const [ux, uy] = unit([hub[0] - from[0], hub[1] - from[1]]);
        const level = ux * cos + uy * sin;
        const lean = (weight) => unit([ux + cos * level * weight, uy + sin * level * weight]);
        const go = lean(1.6), meet = lean(0.5);
        end = [hub[0] - meet[0] * r, hub[1] - meet[1] * r];
        const reach = Math.hypot(end[0] - from[0], end[1] - from[1]) * 0.42;
        bend = [[from[0] + go[0] * reach, from[1] + go[1] * reach], [end[0] - meet[0] * reach, end[1] - meet[1] * reach]];
      }
      const curve = [from, ...bend, end], d = path(curve);
      const drawn = glide(span(t, link.start, 0.8));
      set(link.base, { d, 'stroke-dasharray': drawn < 1 ? '100 100' : 'none', 'stroke-dashoffset': 100 - drawn * 100, opacity: drawn > 0 ? leave : 0 });

      // The whole line turns green, one dot glides along it, and both are gone soon after it lands.
      const packet = packets[link.key]?.findLast((p) => t >= p.start - 0.2);
      const lineOn = packet ? lit([packet.start - 0.2], LAND + 0.3) : 0;
      set(link.lit, { d: lineOn ? d : '', opacity: lineOn });
      set(link.dot, { opacity: lineOn && lit([packet.start - 0.2], LAND + 0.2) });
      if (!lineOn) continue;
      const k = ease(span(t, packet.start, TRAVEL));
      const [cx, cy] = along(curve, packet.read ? 1 - k : k);
      set(link.dot, { cx, cy });
    }

    const names = cam.fits(plan.names);
    const small = Math.max(10.5, 11 * cam.node), large = Math.max(11, 12.5 * cam.node);
    for (const { id, agent, g, body, lit: edge, label } of agentViews) {
      set(g, { transform: move(spots[id]), opacity: fade(agent.in) });
      set(body, { transform: `scale(${cam.node.toFixed(4)})` });
      set(edge, { opacity: lit(active[id], 0.8) });
      set(label, { 'font-size': small, y: 13 * cam.node + small * 1.25, opacity: names * fade(agent.in + 0.35) });
    }
    for (const { id, person, g, body, label } of personViews) {
      set(g, { transform: move(spots[id]), opacity: fade(person.in) });
      set(body, { transform: `scale(${cam.node.toFixed(4)})` });
      set(label, { 'font-size': large, y: 20 * cam.node + large * 1.25 });
    }
  }

  /* Playback */
  const narrow = matchMedia('(max-width: 847px)'); // Same breakpoint as the stage in landing.css.
  const calm = matchMedia('(prefers-reduced-motion: reduce)');
  const captions = [...$('captions').children];
  const scenes = [...$('scenes').querySelectorAll('button')];
  const fills = scenes.map((button) => {
    const fill = button.querySelector('.fill');
    fill.last = {};
    return fill;
  });
  const play = $('play');
  let now = 0, playing = true, seen = true, last = 0, request = 0, shown = -1;

  function show() {
    const settled = calm.matches;
    draw(now, settled);
    const scene = sceneAt(now);
    fills.forEach((fill, i) => {
      const share = settled ? 1 : span(now, STARTS[scene], (STARTS[scene + 1] ?? END) - STARTS[scene]);
      set(fill, { width: i < scene ? 32 : i === scene ? 32 * share : 0 });
    });
    if (scene === shown) return;
    shown = scene;
    captions.forEach((caption, i) => (caption.dataset.on = i === scene));
    scenes.forEach((button, i) => (i === scene ? button.setAttribute('aria-current', 'step') : button.removeAttribute('aria-current')));
  }
  function tick(time) {
    // A long gap means the tab slept; carry on from where it stopped. The first gap can be slightly negative.
    now = (now + clamp(time - last, 0, 50) / 1000) % END;
    last = time;
    show();
    request = requestAnimationFrame(tick);
  }
  function run() {
    cancelAnimationFrame(request);
    play.hidden = calm.matches;
    play.dataset.playing = playing;
    play.setAttribute('aria-label', playing ? 'Pause the film' : 'Play the film');
    if (!playing || !seen || calm.matches) return show();
    last = performance.now();
    request = requestAnimationFrame(tick);
  }
  let cut = 0;
  scenes.forEach((button, i) =>
    button.addEventListener('click', () => {
      const jump = () => {
        now = playing && !calm.matches ? STARTS[i] : STILLS[i];
        film.dataset.cut = false;
        run();
      };
      clearTimeout(cut);
      if (calm.matches) return jump();
      film.dataset.cut = true;
      cut = setTimeout(jump, 160);
    }),
  );
  play.addEventListener('click', () => {
    playing = !playing;
    run();
  });
  const settle = () => {
    if (calm.matches) now = STILLS[4];
    run();
  };
  calm.addEventListener('change', settle);
  new ResizeObserver(([entry]) => {
    ({ width, height } = entry.contentRect);
    plan = narrow.matches ? TALL : WIDE;
    film.setAttribute('viewBox', `0 0 ${n(width)} ${n(height)}`);
    show();
  }).observe($('stage'));
  new IntersectionObserver(([entry]) => {
    seen = entry.isIntersecting;
    run();
  }).observe($('stage'));

  /* Theme */
  const root = document.documentElement;
  const darkQuery = matchMedia('(prefers-color-scheme: dark)');
  const isDark = () => (root.dataset.theme ? root.dataset.theme === 'dark' : darkQuery.matches);
  const labelTheme = () => $('theme').setAttribute('aria-label', `Switch to ${isDark() ? 'light' : 'dark'} theme`);
  $('theme').addEventListener('click', () => {
    root.dataset.theme = isDark() ? 'light' : 'dark';
    labelTheme();
  });
  darkQuery.addEventListener('change', labelTheme);
  labelTheme();

  settle();
})();
