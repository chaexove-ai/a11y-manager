// A11Y Manager — Figma 플러그인 (메인 스레드)
// 선택한 텍스트 레이어의 글자색과, 그 글자 뒤에 실제로 깔린 배경색을 읽어 UI로 보낸다.
// 판정·대안 입력은 ui.html이 맡고, 승인 요청은 프로토타입 주소에 데이터를 실어 연다.

figma.showUI(__html__, { width: 360, height: 720, themeColors: false });

const PLUGIN_KEY = 'a11y';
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

// 칠 목록에서 보이는 단색만 아래에서 위 순서로 합성한다. 그라디언트·이미지가 있으면 판정할 수 없다고 알린다.
function compositeFills(fills, base) {
  let color = base;
  let unsupported = false;
  let painted = false;
  if (!Array.isArray(fills)) return { color, unsupported: true, painted };
  for (const p of fills) {
    if (p.visible === false) continue;
    if (p.type === 'SOLID') {
      const a = (p.opacity === undefined ? 1 : p.opacity);
      color = blend(p.color, a, color);
      painted = true;
    } else {
      unsupported = true;
    }
  }
  return { color, unsupported, painted };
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
    const res = compositeFills(layers[i].fills, color);
    color = res.color;
    if (res.unsupported) unsupported = true;
  }
  return { hex: toHex(color), unsupported };
}

function read(node) {
  if (!node) return { kind: 'none' };
  if (node.type !== 'TEXT') return { kind: 'notText', name: node.name };
  const fills = node.fills === figma.mixed ? node.getRangeFills(0, 1) : node.fills;
  const bg = backgroundOf(node);
  const fgRes = compositeFills(fills, hexToRgb(bg.hex));
  const size = node.fontSize === figma.mixed ? node.getRangeFontSize(0, 1) : node.fontSize;
  const weight = node.fontWeight === figma.mixed ? node.getRangeFontWeight(0, 1) : node.fontWeight;
  const saved = node.getPluginData(PLUGIN_KEY);
  return {
    kind: 'text',
    id: node.id,
    name: node.name,
    text: node.characters.slice(0, 40),
    fg: toHex(fgRes.color),
    bg: bg.hex,
    size: Math.round(size * 10) / 10,
    weight: weight,
    mixed: node.fills === figma.mixed || node.fontSize === figma.mixed,
    unsupported: bg.unsupported || fgRes.unsupported || !fgRes.painted,
    saved: saved ? JSON.parse(saved) : null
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
figma.on('currentpagechange', sendSelection);

figma.ui.onmessage = async msg => {
  if (msg.type === 'ready') {
    const base = await figma.clientStorage.getAsync('baseUrl');
    figma.ui.postMessage({ type: 'config', baseUrl: base || null, fileName: figma.root.name });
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
  if (msg.type === 'clearSaved') {
    const node = await figma.getNodeByIdAsync(msg.nodeId);
    if (node) node.setPluginData(PLUGIN_KEY, '');
    sendSelection();
  }
};
