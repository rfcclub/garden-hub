// The live map of the paired client: one planet per agent, and a short-lived
// link when one sends to another. It is view-only and knows nothing of the hub:
// the page (or tools/preview/map-preview.html) hands it agents and traffic.
// Names are inserted as text, never as HTML.
'use strict';

(function map(root) {
  const YOU = 'you';
  const LINK_TTL_MS = 6000;
  // How long the particle takes from sender to receiver.
  const TRAVEL_MS = 1600;
  // One turn of the inner ring; outer rings are slower.
  const TURN_MS = 240_000;
  const FRAME_MS = 33;
  const SHOWN_EXCHANGES = 4;
  const KEPT_EXCHANGES = 50;
  const SVG = 'http://www.w3.org/2000/svg';

  function ringsFor(count) {
    if (count <= 6) return [{ count, radius: 0.72 }];
    if (count <= 16) return [{ count: 6, radius: 0.55 }, { count: count - 6, radius: 1 }];
    return [{ count: 6, radius: 0.42 }, { count: 10, radius: 0.72 }, { count: count - 16, radius: 1 }];
  }

  // Where each planet is at `time`. The user is the centre; agents keep their
  // order by key, so a planet stays put while traffic comes and goes.
  function layout(keys, { width, height, time = 0 }) {
    const centre = { x: width / 2, y: height / 2 };
    const places = new Map([[YOU, { ...centre, r: 15 }]]);
    const others = keys.filter((key) => key !== YOU).sort();
    const r = others.length > 12 ? 9 : 13;
    let next = 0;
    ringsFor(others.length).forEach((ring, index) => {
      const turn = (2 * Math.PI * time) / (TURN_MS * (1 + index / 2));
      for (let i = 0; i < ring.count; i += 1) {
        const angle = (2 * Math.PI * i) / ring.count + index * 0.6 - Math.PI / 2 + turn;
        places.set(others[next], {
          x: centre.x + Math.cos(angle) * Math.max(0, centre.x - 34) * ring.radius,
          y: centre.y + Math.sin(angle) * Math.max(0, centre.y - 36) * ring.radius,
          r,
        });
        next += 1;
      }
    });
    return places;
  }

  // One link per direction between two planets; new traffic starts it again.
  function addLink(links, from, to, now) {
    if (from === to) return links;
    return [...links.filter((link) => link.from !== from || link.to !== to), { from, to, at: now }];
  }

  // Mirrors linkAlive in tools/ghub-client-rules.ts.
  const linkAlive = (age, ttl) => (age >= ttl ? 0 : 1);

  const liveLinks = (links, now, ttl = LINK_TTL_MS) => links.filter((link) => linkAlive(now - link.at, ttl));

  // The particle runs once, then the link fades until it is gone.
  function linkState(link, now, ttl = LINK_TTL_MS) {
    const age = Math.max(0, now - link.at);
    if (!linkAlive(age, ttl)) return null;
    const travel = Math.min(TRAVEL_MS, ttl / 2);
    return { progress: Math.min(1, age / travel), opacity: age <= travel ? 1 : 1 - (age - travel) / (ttl - travel) };
  }

  // A link bends to one side of its direction, so a line does not run through a
  // planet in between and the two directions of a pair stay apart.
  function curve(from, to) {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const length = Math.hypot(dx, dy) || 1;
    const bend = Math.min(44, length * 0.18);
    const control = { x: (from.x + to.x) / 2 - (dy / length) * bend, y: (from.y + to.y) / 2 + (dx / length) * bend };
    const at = (t, axis) => (1 - t) ** 2 * from[axis] + 2 * (1 - t) * t * control[axis] + t ** 2 * to[axis];
    return {
      path: `M${from.x.toFixed(1)} ${from.y.toFixed(1)}Q${control.x.toFixed(1)} ${control.y.toFixed(1)} ${to.x.toFixed(1)} ${to.y.toFixed(1)}`,
      point: (t) => ({ x: at(t, 'x'), y: at(t, 'y') }),
    };
  }

  // Newest first, one entry per direction.
  function addExchange(list, { from, to, at }) {
    if (from === to) return list;
    const same = (entry) => entry.from === from && entry.to === to;
    const known = list.find(same);
    if (known && known.at >= at) return list;
    return [...list.filter((entry) => !same(entry)), { from, to, at }]
      .sort((a, b) => b.at - a.at)
      .slice(0, KEPT_EXCHANGES);
  }

  function ago(ms) {
    const seconds = Math.max(0, Math.floor(ms / 1000));
    if (seconds < 60) return `${seconds}s ago`;
    if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
    if (seconds < 172_800) return `${Math.floor(seconds / 3600)}h ago`;
    return `${Math.floor(seconds / 86_400)}d ago`;
  }

  function colourOf(key) {
    let sum = 0;
    for (const char of String(key)) sum = (sum + char.codePointAt(0)) % 6;
    return sum;
  }

  // svg draws the map, recent lists the last exchanges, label names the
  // tapped planet.
  function create({ svg, recent = null, label = null, ttl = LINK_TTL_MS, window: win = root }) {
    const document = svg.ownerDocument;
    const node = (tag, attributes = {}) => {
      const element = document.createElementNS(SVG, tag);
      for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, String(value));
      return element;
    };
    const linkLayer = node('g', { class: 'map-links' });
    const planetLayer = node('g', { class: 'map-planets' });
    svg.append(linkLayer, planetLayer);

    let agents = [];
    let links = [];
    let exchanges = [];
    let selected = null;
    let running = false;
    let frame = null;
    let timer = null;
    let drawnAt = 0;
    const planets = new Map();
    const drawn = new Map();
    const calm = () => win.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches === true;

    const nameOf = (key) => (key === YOU ? 'You' : agents.find((agent) => agent.key === key)?.name ?? key);
    const describe = (entry, now) => `${nameOf(entry.from)} → ${nameOf(entry.to)}, ${ago(now - entry.at)}`;
    const presence = (key) => {
      if (key === YOU) return 'this device';
      const online = agents.find((agent) => agent.key === key)?.online;
      return online === true ? 'online' : online === false ? 'offline' : 'state unknown';
    };

    function planet(key) {
      let entry = planets.get(key);
      if (entry) return entry;
      const group = node('g', { tabindex: 0, role: 'button' });
      const circle = node('circle', { class: 'map-body' });
      const text = node('text', { 'text-anchor': 'middle' });
      group.append(node('circle', { class: 'map-hit', r: 24 }), circle, text);
      const pick = (event) => {
        event.stopPropagation();
        select(key);
      };
      group.addEventListener('click', pick);
      group.addEventListener('keydown', (event) => { if (event.key === 'Enter') pick(event); });
      planetLayer.append(group);
      entry = { group, circle, text };
      planets.set(key, entry);
      return entry;
    }

    function drawPlanets(places) {
      const keys = new Set(places.keys());
      for (const [key, entry] of planets) {
        if (keys.has(key)) continue;
        entry.group.remove();
        planets.delete(key);
      }
      for (const [key, place] of places) {
        const entry = planet(key);
        const online = key === YOU ? true : agents.find((agent) => agent.key === key)?.online;
        const kind = key === YOU ? 'you' : `colour-${colourOf(key)}`;
        const state = online === true ? 'online' : online === false ? 'offline' : 'unknown';
        entry.group.setAttribute('class', `map-planet ${kind} ${state}${key === selected ? ' selected' : ''}`);
        entry.group.setAttribute('transform', `translate(${place.x.toFixed(1)} ${place.y.toFixed(1)})`);
        entry.group.setAttribute('aria-label', `${nameOf(key)}, ${presence(key)}`);
        entry.circle.setAttribute('r', String(place.r));
        entry.text.setAttribute('y', String(place.r + 14));
        if (entry.text.textContent !== nameOf(key)) entry.text.textContent = nameOf(key);
      }
    }

    function drawLinks(places, now) {
      links = liveLinks(links, now, ttl);
      const wanted = new Set();
      for (const link of links) {
        const from = places.get(link.from);
        const to = places.get(link.to);
        if (!from || !to) continue;
        const key = JSON.stringify([link.from, link.to]);
        wanted.add(key);
        let entry = drawn.get(key);
        if (!entry) {
          const group = node('g', { class: 'map-link' });
          const line = node('path');
          const particle = node('circle', { class: 'map-particle', r: 4 });
          group.append(line, particle);
          linkLayer.append(group);
          entry = { group, line, particle };
          drawn.set(key, entry);
        }
        const state = linkState(link, now, ttl);
        entry.group.setAttribute('opacity', state.opacity.toFixed(2));
        const shape = curve(from, to);
        entry.line.setAttribute('d', shape.path);
        const moving = !calm() && state.progress < 1;
        entry.particle.setAttribute('visibility', moving ? 'visible' : 'hidden');
        const at = shape.point(state.progress);
        entry.particle.setAttribute('cx', at.x.toFixed(1));
        entry.particle.setAttribute('cy', at.y.toFixed(1));
      }
      for (const [key, entry] of drawn) {
        if (wanted.has(key)) continue;
        entry.group.remove();
        drawn.delete(key);
      }
    }

    function drawText(now) {
      if (recent) {
        const lines = exchanges.slice(0, SHOWN_EXCHANGES).map((entry) => describe(entry, now));
        const shown = [...recent.children].map((item) => item.textContent);
        if (JSON.stringify(lines) !== JSON.stringify(shown)) {
          recent.replaceChildren(...lines.map((line) => {
            const item = document.createElement('li');
            item.textContent = line;
            return item;
          }));
        }
      }
      if (label) {
        label.hidden = selected === null;
        const last = selected === null ? null : exchanges.find((entry) => entry.from === selected || entry.to === selected);
        const text = selected === null ? ''
          : [nameOf(selected), presence(selected), last ? describe(last, now) : 'no exchange yet'].join(' · ');
        if (label.textContent !== text) label.textContent = text;
      }
    }

    function draw(now = Date.now()) {
      const width = svg.clientWidth || 360;
      const height = svg.clientHeight || 420;
      svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
      const places = layout([YOU, ...agents.map((agent) => agent.key)], { width, height, time: calm() ? 0 : now });
      drawPlanets(places);
      drawLinks(places, now);
      drawText(now);
    }

    function select(key) {
      selected = key === selected ? null : key;
      draw();
    }

    function tick() {
      if (!running) return;
      const now = Date.now();
      if (now - drawnAt >= FRAME_MS) {
        drawnAt = now;
        draw(now);
      }
      frame = win.requestAnimationFrame(tick);
    }

    // With reduced motion nothing drifts or travels; the map is only redrawn
    // often enough to drop old links and keep the ages current.
    function start() {
      if (running) return;
      running = true;
      if (calm() || typeof win.requestAnimationFrame !== 'function') timer = win.setInterval(() => draw(), 500);
      else frame = win.requestAnimationFrame(tick);
    }

    function stop() {
      running = false;
      if (timer !== null) win.clearInterval(timer);
      if (frame !== null) win.cancelAnimationFrame(frame);
      timer = null;
      frame = null;
    }

    svg.addEventListener('click', () => { if (selected !== null) select(selected); });

    return {
      draw,
      select,
      start,
      stop,
      get running() { return running; },
      // Every agent but the user: { key, name, online: true | false | null }.
      setAgents(list) {
        agents = list.filter((agent) => agent.key !== YOU);
        if (selected !== null && selected !== YOU && !agents.some((agent) => agent.key === selected)) selected = null;
        draw();
      },
      // `at` is when it was sent; `link: false` only records it in the text.
      traffic(from, to, { at = Date.now(), link = true } = {}) {
        exchanges = addExchange(exchanges, { from, to, at });
        if (link) links = addLink(links, from, to, Date.now());
        draw();
      },
      clear() {
        agents = [];
        links = [];
        exchanges = [];
        selected = null;
        draw();
      },
    };
  }

  root.GhubMap = { YOU, LINK_TTL_MS, layout, addLink, linkAlive, liveLinks, linkState, curve, addExchange, ago, create };
})(window);
