// A11Y Manager — Figma 플러그인 (메인 스레드)
// 선택한 텍스트 레이어의 글자색과, 그 글자 뒤에 실제로 깔린 배경색을 읽어 UI로 보낸다.
// 판정·대안 입력은 ui.html이 맡고, 승인 요청은 프로토타입 주소에 데이터를 실어 연다.

figma.showUI(__html__, { width: 360, height: 720, themeColors: false });

const PLUGIN_KEY = 'a11y';
const APPLY_KEY = 'a11y-applied';   // 대안을 레이어에 적용했을 때 원래 색을 보관한다
const REVIEW_TAG = '[검토 중] ';
// 배경이 될 수 있는 층: 글자·선은 배경이 아니다
const isSurface = n => n.visible !== false && 'fills' in n && n.type !== 'TEXT' && n.type !== 'LINE';

function toHex(c) {
  const h = v => Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(2, '0');
  return ('#' + h(c.r) + h(c.g) + h(c.b)).toUpperCase();
}

// 위 색(불투명도 a)을 아래 색 위에 합성한다
function blend(top, a, bottom) {
  return {
    r: top.r * a + bottom.r * (1 - a),
    g: top.g * a + bottom.g * (1 - a),
    b: top.b * a + bottom.b * (1 - a)
  };
}

// 칠 목록을 아래에서 위 순서로 합성한다. 불투명한 단색이 덮으면 그 아래의 그라디언트·이미지는 보이지 않으므로 경고를 지운다.
function compositeFills(fills, base, layerOpacity) {
  const lo = layerOpacity === undefined ? 1 : layerOpacity;
  let color = base;
  let unsupported = false;
  let painted = false;
  let covered = false;
  if (!Array.isArray(fills)) return { color, unsupported: true, painted, covered };
  for (const p of fills) {
    if (p.visible === false) continue;
    if (p.type === 'SOLID') {
      const a = (p.opacity === undefined ? 1 : p.opacity) * lo;
      color = blend(p.color, a, color);
      painted = true;
      if (a >= 0.999) { unsupported = false; covered = true; }
    } else {
      unsupported = true;
    }
  }
  return { color, unsupported, painted, covered };
}

function contains(outer, inner) {
  return outer && inner &&
    outer.x <= inner.x + 0.5 && outer.y <= inner.y + 0.5 &&
    outer.x + outer.width >= inner.x + inner.width - 0.5 &&
    outer.y + outer.height >= inner.y + inner.height - 0.5;
}

// 글자 뒤에 깔린 층을 먼 것부터 모아 합성한다:
// 페이지 배경 → 바깥 프레임 → … → 같은 부모 안에서 글자보다 아래에 있는 도형
function backgroundOf(node) {
  const box = node.absoluteBoundingBox;
  const layers = [];   // 가까운 것부터 쌓은 뒤 뒤집는다
  let cur = node;
  while (cur.parent && cur.parent.type !== 'PAGE' && cur.parent.type !== 'DOCUMENT') {
    const parent = cur.parent;
    const idx = parent.children.indexOf(cur);
    for (let i = idx - 1; i >= 0; i--) {
      const sib = parent.children[i];
      if (!isSurface(sib)) continue;
      if (!contains(sib.absoluteBoundingBox, box)) continue;
      layers.push(sib);
    }
    if ('fills' in parent) layers.push(parent);
    cur = parent;
  }
  // 최상위 레이어보다 아래에 있는 페이지 직속 도형
  if (cur.parent && cur.parent.type === 'PAGE') {
    const page = cur.parent;
    const idx = page.children.indexOf(cur);
    for (let i = idx - 1; i >= 0; i--) {
      const sib = page.children[i];
      if (isSurface(sib) && contains(sib.absoluteBoundingBox, box)) layers.push(sib);
    }
  }
  const pageBg = (figma.currentPage.backgrounds || []).find(p => p.type === 'SOLID');
  let color = pageBg ? pageBg.color : { r: 1, g: 1, b: 1 };
  let unsupported = false;
  for (let i = layers.length - 1; i >= 0; i--) {
    const layer = layers[i];
    const res = compositeFills(layer.fills, color, layer.opacity === undefined ? 1 : layer.opacity);
    color = res.color;
    unsupported = res.covered ? res.unsupported : (unsupported || res.unsupported);
  }
  return { hex: toHex(color), unsupported };
}

function read(node) {
  if (!node) return { kind: 'none' };
  if (node.type !== 'TEXT') return { kind: 'notText', name: node.name };
  const bg = backgroundOf(node);
  const base = hexToRgb(bg.hex);
  // 글자 안에 색·크기·굵기가 섞여 있으면 구간마다 따로 읽는다 (UI가 가장 불리한 구간으로 판정)
  const segs = [];
  let segUnsupported = false;
  let linked = false;
  // 글자 레이어와 그 부모들의 불투명도(투명도 슬라이더)까지 곱해야 실제로 보이는 글자색이 된다
  let op = 1;
  for (let n = node; n && n.type !== 'PAGE'; n = n.parent) if (typeof n.opacity === 'number') op *= n.opacity;
  for (const sg of node.getStyledTextSegments(['fills', 'fontSize', 'fontWeight', 'fillStyleId'])) {
    if (sg.fillStyleId || (Array.isArray(sg.fills) && sg.fills.some(f => f.boundVariables && f.boundVariables.color))) linked = true;
    const r = compositeFills(sg.fills, base, op);
    if (r.unsupported || !r.painted) segUnsupported = true;
    const one = { text: sg.characters.trim().slice(0, 24), fg: toHex(r.color), size: Math.round(sg.fontSize * 10) / 10, weight: sg.fontWeight };
    const same = segs.find(x => x.fg === one.fg && x.size === one.size && x.weight === one.weight);
    if (!same) segs.push(one);
  }
  const fgRes = { color: hexToRgb(segs[0] ? segs[0].fg : '#000000'), unsupported: segUnsupported, painted: segs.length > 0 };
  const size = segs[0] ? segs[0].size : 16;
  const weight = segs[0] ? segs[0].weight : 400;
  const saved = node.getPluginData(PLUGIN_KEY);
  const appliedRaw = node.getPluginData(APPLY_KEY);
  const applied = appliedRaw ? JSON.parse(appliedRaw) : null;
  // 팀 모드 시안은 아직 확정 전이라, 판정은 원래 색 기준으로 보여 준다
  if (applied && applied.mode === 'team') {
    return {
      kind: 'text', id: node.id, name: applied.name, text: node.characters.slice(0, 40),
      fg: applied.judged.fg, bg: bg.hex, size: applied.judged.size, weight: applied.judged.weight,
      segments: [applied.judged], mixed: false, unsupported: bg.unsupported,
      saved: saved ? JSON.parse(saved) : null, applied: { mode: 'team', alt: applied.alt, original: applied.judged.fg }
    };
  }
  return {
    kind: 'text',
    id: node.id,
    name: node.name,
    text: node.characters.slice(0, 40),
    fg: toHex(fgRes.color),
    bg: bg.hex,
    size: size,
    weight: weight,
    segments: segs,
    opacity: Math.round(op * 1000) / 1000,
    ownOpacity: typeof node.opacity === 'number' ? node.opacity : 1,
    linked: linked,
    mixed: segs.length > 1,
    unsupported: bg.unsupported || fgRes.unsupported || !fgRes.painted,
    saved: saved ? JSON.parse(saved) : null,
    applied: applied ? { mode: applied.mode, alt: applied.alt, original: applied.judged.fg } : null
  };
}

function hexToRgb(hex) {
  const h = hex.replace('#', '');
  return { r: parseInt(h.substr(0, 2), 16) / 255, g: parseInt(h.substr(2, 2), 16) / 255, b: parseInt(h.substr(4, 2), 16) / 255 };
}

const SCAN_LIMIT = 300;

// 프레임·그룹·섹션을 고르면 안의 보이는 텍스트를 모두 판정한다
function scan(root) {
  const texts = root.findAll(n => n.type === 'TEXT' && n.visible !== false && n.characters.trim().length > 0);
  const items = texts.slice(0, SCAN_LIMIT).map(read).filter(d => d.kind === 'text');
  return { kind: 'scan', id: root.id, name: root.name, items, total: texts.length, limited: texts.length > SCAN_LIMIT };
}

function sendSelection() {
  const sel = figma.currentPage.selection;
  if (sel.length > 1) { figma.ui.postMessage({ type: 'selection', data: { kind: 'many' } }); return; }
  const node = sel[0];
  if (node && node.type !== 'TEXT' && 'findAll' in node) { figma.ui.postMessage({ type: 'selection', data: scan(node) }); return; }
  figma.ui.postMessage({ type: 'selection', data: read(node) });
}

figma.on('selectionchange', sendSelection);

// 피그마에서 색·불투명도·글자를 고치면 창에도 바로 반영한다 (선택을 다시 하지 않아도 되게)
let refreshTimer = null;
function scheduleRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(sendSelection, 150);
}
function onNodeChange(e) {
  if (!figma.currentPage.selection.length) return;
  // 선택한 레이어 자신·부모·배경 도형 중 무엇이 바뀌어도 결과가 달라질 수 있어, 선택이 있으면 다시 읽는다
  if (e.nodeChanges.some(c => c.type === 'PROPERTY_CHANGE' || c.type === 'CREATE' || c.type === 'DELETE')) scheduleRefresh();
}
let watchedPage = null;
function watchPage() {
  if (watchedPage) watchedPage.off('nodechange', onNodeChange);
  watchedPage = figma.currentPage;
  watchedPage.on('nodechange', onNodeChange);
}
watchPage();
figma.on('currentpagechange', () => { watchPage(); sendSelection(); });

figma.ui.onmessage = async msg => {
  if (msg.type === 'ready') {
    const base = await figma.clientStorage.getAsync('baseUrl');
    const mode = await figma.clientStorage.getAsync('mode');
    figma.ui.postMessage({ type: 'config', baseUrl: base || null, fileName: figma.root.name, mode: mode || 'team' });
    sendSelection();
  }
  if (msg.type === 'saveBase') {
    await figma.clientStorage.setAsync('baseUrl', msg.baseUrl);
  }
  if (msg.type === 'send') {
    const node = await figma.getNodeByIdAsync(msg.nodeId);
    if (node) {
      // 요청을 보낸 레이어에는 기록을 남겨, 다시 선택했을 때 같은 요청을 또 보내지 않도록 알린다
      node.setPluginData(PLUGIN_KEY, JSON.stringify({ status: 'PENDING', alt: msg.alt, project: msg.projectName, at: new Date().toISOString() }));
    }
    figma.openExternal(msg.url);
    figma.notify('A11Y Manager에 승인 요청을 열었습니다');
    sendSelection();
  }
  if (msg.type === 'focus') {
    // 목록에서 고른 레이어로 이동 — 선택이 바뀌면 단일 판정 화면이 열린다
    const node = await figma.getNodeByIdAsync(msg.nodeId);
    if (node) { figma.currentPage.selection = [node]; figma.viewport.scrollAndZoomIntoView([node]); }
  }
  if (msg.type === 'apply') {
    const node = await figma.getNodeByIdAsync(msg.nodeId);
    if (!node || node.type !== 'TEXT') return;
    const fonts = node.getRangeAllFontNames(0, node.characters.length);
    await Promise.all(fonts.map(f => figma.loadFontAsync(f)));
    const prev = node.getPluginData(APPLY_KEY);
    // 원래 색은 처음 적용할 때 한 번만 보관한다 (다시 적용해도 진짜 원본으로 되돌아가게)
    const keep = prev ? JSON.parse(prev) : {
      name: node.name,
      judged: msg.judged,
      len: node.characters.length,
      ranges: node.getStyledTextSegments(['fills', 'fillStyleId']).map(sg => ({ start: sg.start, end: sg.end, fills: sg.fills, styleId: sg.fillStyleId || '' }))
    };
    const base = hexToRgb(backgroundOf(node).hex);
    let op = 1;
    for (let n = node; n && n.type !== 'PAGE'; n = n.parent) if (typeof n.opacity === 'number') op *= n.opacity;
    const paint = [{ type: 'SOLID', color: hexToRgb(msg.alt) }];
    for (const r of keep.ranges) {
      // 판정에 걸린 색 구간만 바꾸고, 강조색 같은 다른 구간은 그대로 둔다
      if (toHex(compositeFills(r.fills, base, op).color) === msg.judged.fg) node.setRangeFills(r.start, r.end, paint);
    }
    keep.alt = msg.alt; keep.mode = msg.mode;
    const bare = node.name.startsWith(REVIEW_TAG) ? node.name.slice(REVIEW_TAG.length) : node.name;
    node.name = msg.mode === 'team' ? REVIEW_TAG + bare : bare;
    node.setPluginData(APPLY_KEY, JSON.stringify(keep));
    figma.notify(msg.mode === 'team' ? '승인 전 미리 적용했습니다 — 레이어 이름에 [검토 중]을 붙였습니다' : '대체 색상을 적용했습니다');
    sendSelection();
  }
  if (msg.type === 'revert') {
    const node = await figma.getNodeByIdAsync(msg.nodeId);
    const raw = node && node.getPluginData(APPLY_KEY);
    if (!raw) return;
    const keep = JSON.parse(raw);
    const fonts = node.getRangeAllFontNames(0, node.characters.length);
    await Promise.all(fonts.map(f => figma.loadFontAsync(f)));
    // 적용한 뒤 글자를 고쳤으면 구간 위치가 어긋나므로, 첫 구간의 원래 색을 글자 전체에 되돌린다
    const ranges = node.characters.length === keep.len ? keep.ranges
      : [{ start: 0, end: node.characters.length, fills: keep.ranges[0].fills, styleId: keep.ranges[0].styleId }];
    for (const r of ranges) {
      if (r.end <= r.start) continue;
      // 색상 스타일에 연결돼 있던 구간은 스타일 연결까지 되살린다
      if (r.styleId) await node.setRangeFillStyleIdAsync(r.start, r.end, r.styleId);
      else node.setRangeFills(r.start, r.end, r.fills);
    }
    if (node.characters.length !== keep.len) figma.notify('적용한 뒤 글자가 바뀌어, 첫 구간의 원래 색으로 글자 전체를 되돌렸습니다');
    // 그사이 레이어 이름을 바꿨을 수 있으니, 원래 이름을 덮어쓰지 않고 [검토 중] 표시만 뗀다
    node.name = node.name.startsWith(REVIEW_TAG) ? node.name.slice(REVIEW_TAG.length) : node.name;
    node.setPluginData(APPLY_KEY, '');
    figma.notify('원래 색으로 되돌렸습니다');
    sendSelection();
  }
  if (msg.type === 'opacityFull') {
    // 불투명도는 이 글자 레이어 것만 올린다 (부모 프레임까지 바꾸면 다른 요소가 같이 변한다)
    const node = await figma.getNodeByIdAsync(msg.nodeId);
    if (node && typeof node.opacity === 'number' && node.opacity < 1) {
      node.opacity = 1;
      figma.notify('글자 레이어 불투명도를 100%로 올렸습니다 — 되돌리려면 ⌘Z');
      sendSelection();
    }
  }
  if (msg.type === 'saveMode') {
    await figma.clientStorage.setAsync('mode', msg.mode);
  }
  if (msg.type === 'clearSaved') {
    const node = await figma.getNodeByIdAsync(msg.nodeId);
    if (node) node.setPluginData(PLUGIN_KEY, '');
    sendSelection();
  }
};
