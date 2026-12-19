const fs = require('fs');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const {
  detectProductType,
  titleShort,
  hasAmbiguousToiletQuantity,
  hasVariablePrice,
  toiletUseCount,
  matchesPageType,
  candidateTier,
  prioritizeProductVariety,
  isEmergencyFoodSetCandidate
} = require('./fetch-products');
const { isApprovedBaseProductUrl } = require('./paid-checkout-url.cjs');
const { procurementCandidates } = require('./procurement-candidates.cjs');

const projectRoot = path.resolve(__dirname, '..');
const root = path.join(projectRoot, 'dist');
const paidProduct = JSON.parse(fs.readFileSync(path.join(projectRoot, 'data', 'paid-product.json'), 'utf8'));
const indexNow = JSON.parse(fs.readFileSync(path.join(projectRoot, 'data', 'indexnow.json'), 'utf8'));
const paidProductPreview = process.env.PAID_KIT_PREVIEW === '1';
const paidProductEnabled = paidProduct.published || paidProductPreview;
const paidProductCheckoutUrl = process.env.PAID_KIT_CHECKOUT_URL || paidProduct.checkoutUrl || '';
const paidProductAllowedHosts = (process.env.PAID_KIT_ALLOWED_HOSTS || '')
  .split(',').map((host) => host.trim().toLowerCase()).filter(Boolean)
  .concat(Array.isArray(paidProduct.allowedCheckoutHosts) ? paidProduct.allowedCheckoutHosts.map((host) => String(host).toLowerCase()) : []);
const paidProductRelative = path.join('pages', `${paidProduct.slug}.html`);
const paidProductPath = path.join(root, paidProductRelative);
function isPlaceholderCheckoutHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return /(^|\.)(example(?:\.(?:com|net|org))?|localhost|invalid|test)$/.test(host) || net.isIP(host) !== 0;
}

function walkHtml(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).flatMap((name) => {
    const file = path.join(dir, name);
    if (fs.statSync(file).isDirectory()) return walkHtml(file);
    return file.endsWith('.html') ? [file] : [];
  });
}

const allHtmlFiles = walkHtml(root);
const files = allHtmlFiles.filter((file) => !path.basename(file).startsWith('google'));
const knownFiles = new Set(allHtmlFiles.map((file) => path.resolve(file)));
const forbidden = /編集方針|参考サイトから反映|反映した入口|TOPの上部|商品取得を改善|取得条件|プロンプト|作業メモ|AI臭|UI上|次工程/;
const issues = [];
if (!/^[A-Za-z0-9-]{8,128}$/.test(indexNow.key || '')) issues.push('indexnow.json: key format is invalid');
if (indexNow.host !== 'jigyousho-bousai.com') issues.push('indexnow.json: host is invalid');
if (indexNow.endpoint !== 'https://api.indexnow.org/indexnow') issues.push('indexnow.json: endpoint is invalid');
if (typeof paidProduct.published !== 'boolean') issues.push('paid-product.json: published must be a boolean');
if (typeof paidProduct.name !== 'string' || !paidProduct.name.trim()) issues.push('paid-product.json: name is required');
if (!Number.isInteger(paidProduct.price) || paidProduct.price <= 0) issues.push('paid-product.json: price must be a positive integer');
for (const host of ['example.com', 'example.test', 'localhost', '127.0.0.1', '::1']) {
  if (!isPlaceholderCheckoutHost(host)) issues.push(`checkout host guard failed: ${host}`);
}

const productTitleFixtures = [
  ['防災セット 2人用 保存水 簡易トイレ 防災リュック', 'disaster-set', '防災セット'],
  ['折りたたみ ウォータータンク 15L 給水袋 保存水', 'water-container', '給水用品'],
  ['簡易トイレ 100回分 15年保存 防災セット', 'toilet', '非常用トイレ'],
  ['モバイルバッテリー 60000mAh Max27W 電気毛布用', 'mobile-power', 'モバイルバッテリー'],
  ['保存水 2L 6本 5年保存', 'water', '保存水']
];
if (isEmergencyFoodSetCandidate({ productType: 'food', titleRaw: '非常食 カゴメ 野菜ジュース 190g×1本', summary: '1缶に野菜1日分' })) issues.push('single beverage accepted as an emergency food set');
if (!isEmergencyFoodSetCandidate({ productType: 'food', titleRaw: '非常食セット 1人用 3日分 9食' })) issues.push('three-day emergency food set rejected');
const foodTitleA = titleShort('非常食 保存食セット 1人 3日分 11種 長期保存 アレルギー配慮');
const foodTitleB = titleShort('非常食 保存食セット 1人 3日分 11種類 16点 5年保存 調理不要 水不要');
if (foodTitleA === foodTitleB || !foodTitleA.includes('11種') || !foodTitleB.includes('16点')) issues.push('emergency food titles must expose distinguishing set contents');

for (const [raw, expectedType, expectedLabel] of productTitleFixtures) {
  const actualType = detectProductType(raw);
  const actualTitle = titleShort(raw);
  if (actualType !== expectedType || !actualTitle.includes(expectedLabel)) {
    issues.push(`product title classification failed: ${raw}`);
  }
}
const powerTitle = titleShort('Jackery ポータブル電源 1070Wh 定格1500W');
if (!powerTitle.includes('1070Wh') || !powerTitle.includes('1500W') || powerTitle.includes('1070W ')) {
  issues.push('product title classification failed: Wh must not be duplicated as W');
}
const modelTitle = titleShort('簡単トイレ OKT02L 100回分');
if (modelTitle.includes('2L') || !modelTitle.includes('非常用トイレ')) {
  issues.push('product title classification failed: model number must not become capacity');
}
if (detectProductType('長期保存天然水 500ml') !== 'water') {
  issues.push('product title classification failed: long-life natural water');
}
if (detectProductType('大雨対策 吸水バッグ 20枚') !== 'flood-control') {
  issues.push('product title classification failed: absorbent flood bag must be flood-control');
}
if (detectProductType('業務用 ウェットティッシュ 防災備蓄') !== 'hygiene') {
  issues.push('product title classification failed: emergency wipes must be hygiene');
}
if (!titleShort('業務用 ウェットティッシュ 20枚 防災備蓄').includes('除菌ウェットティッシュ')) {
  issues.push('product title shortening failed: hygiene item must keep its practical use');
}
for (const compoundSetTitle of ['ヘルメット付き 防災セット 2人用', '防災セット 2人用 ヘルメット付き', '2人用 防災セット リュック シュラフ ラジオ 非常用トイレ 20回分']) {
  if (detectProductType(compoundSetTitle) !== 'disaster-set') {
    issues.push('product title classification failed: bundled disaster set must not depend on word order');
  }
}
if (detectProductType('防災ヘルメット 単品') !== 'safety') {
  issues.push('product title classification failed: standalone helmet must be safety');
}
for (const toiletSetTitle of ['ヘルメット付き 簡易トイレ 100回分 防災セット', '非常用トイレ 100回分 15年保存 防災セット']) {
  if (detectProductType(toiletSetTitle) !== 'toilet') {
    issues.push('product title classification failed: toilet-specific quantity must not depend on word order');
  }
}
const varietyFixture = prioritizeProductVariety([
  { itemCode: 'a1', titleShort: '同一商品 100回分', productType: 'toilet' },
  { itemCode: 'a2', titleShort: '同一商品 100回分', productType: 'toilet' },
  { itemCode: 'a3', titleShort: '別商品 50回分', productType: 'toilet' },
  { itemCode: 'b1', titleShort: '保存水 2L', productType: 'water' }
]);
if (varietyFixture.map((item) => item.itemCode).join(',') !== 'a1,b1,a3,a2') {
  issues.push('product variety ordering failed: types and semantic duplicates are not prioritized correctly');
}
if (!hasAmbiguousToiletQuantity('簡易トイレ 20回分 60回分 120回分')) {
  issues.push('product variant detection failed: multiple toilet quantities');
}
if (!hasAmbiguousToiletQuantity('簡易トイレ 10/100回分')) {
  issues.push('product variant detection failed: slash-separated toilet quantities');
}
if (hasAmbiguousToiletQuantity('携帯トイレ 4回分×3袋セット')) {
  issues.push('product variant detection failed: fixed pack quantity must remain eligible');
}
if (toiletUseCount('携帯トイレ 4回分×3袋セット') !== 12) {
  issues.push('product quantity parsing failed: fixed pack total must be multiplied');
}
if (toiletUseCount('携帯トイレ 4回分×3袋セット 合計12回分') !== 12) {
  issues.push('product quantity parsing failed: stated fixed pack total must remain eligible');
}
if (hasAmbiguousToiletQuantity('携帯トイレ 4回分×3袋セット 合計12回分')) {
  issues.push('product variant detection failed: stated fixed pack total must not look selectable');
}
if (titleShort('携帯トイレ 4回分×3袋セット 合計12回分').includes('回数選択式')) {
  issues.push('product title failed: fixed pack must not be labelled selectable');
}
if (toiletUseCount('非常用トイレ 1回分 5個 セット') !== 5) {
  issues.push('product quantity parsing failed: bundled single-use toilets must be totaled');
}
if (titleShort('非常用トイレ 1回分 5個 セット') !== '5回分 非常用トイレ') {
  issues.push('product title failed: bundled single-use toilets must show total uses');
}
if (toiletUseCount('非常用トイレ 1回分 5袋セット') !== 5) {
  issues.push('product quantity parsing failed: bundled single-use toilet bags must be totaled');
}
if (matchesPageType({ titleRaw: 'ソーラーパネル 120W ポータブル電源用 太陽光パネル' }, { slug: 'portable-power-kaigo' })) {
  issues.push('product page matching failed: standalone solar panels must be excluded from portable power comparisons');
}
if (matchesPageType({ titleRaw: 'ソーラーパネル 200W 1000Wh対応 ポータブル電源用' }, { slug: 'portable-power-kaigo' })) {
  issues.push('product page matching failed: compatible-capacity text must not make a standalone panel eligible');
}
if (!matchesPageType({ titleRaw: 'ポータブル電源 1070Wh 定格1500W ソーラーパネルセット' }, { slug: 'portable-power-kaigo' })) {
  issues.push('product page matching failed: portable power and solar panel bundles must remain eligible');
}
if (titleShort('Jackery Solar Generator 1000 New 1070Wh 100W ポータブル電源 ソーラーパネル セット 定格1500W') !== 'Jackery 1070Wh 1500W ソーラーパネルセット ポータブル電源') {
  issues.push('product title failed: rated output must take priority over solar panel wattage');
}
if (titleShort('Jackery Solar Generator 1000 New 1070Wh 100W ポータブル電源 ソーラーパネル セット') !== 'Jackery 1070Wh ソーラーパネルセット ポータブル電源') {
  issues.push('product title failed: panel wattage must be omitted when station output is unknown');
}
if (titleShort('Jackery 1070Wh ポータブル電源 ソーラーパネルセット パネル定格出力100W') !== 'Jackery 1070Wh ソーラーパネルセット ポータブル電源') {
  issues.push('product title failed: panel rated output must not be treated as station output');
}
if (titleShort('Jackery 1070Wh ポータブル電源 ソーラーパネルセット パネル：定格出力100W') !== 'Jackery 1070Wh ソーラーパネルセット ポータブル電源') {
  issues.push('product title failed: punctuated panel output must not be treated as station output');
}
if (candidateTier({ titleRaw: '防災セット 二人用 家族用' }, { slug: 'office-bichiku' }) !== 'demoted') {
  issues.push('product ranking failed: household two-person kits must be demoted on office pages');
}
if (candidateTier({ titleRaw: '防災セット 1人用 法人・企業向け' }, { slug: 'office-bichiku' }) !== 'supplementary') {
  issues.push('product ranking failed: one-person business kits without a stated duration must stay supplementary');
}
if (candidateTier({ titleRaw: '防災セット 1人用', summary: '官公庁など法人8000社が採用' }, { slug: 'office-bichiku' }) !== 'supplementary') {
  issues.push('product ranking failed: adoption copy must not replace a stated stock duration');
}
if (candidateTier({ titleRaw: '法人向け 防災備蓄セット 10人用 3日分 保存水 非常食 簡易トイレ' }, { slug: 'office-bichiku' }) !== 'preferred') {
  issues.push('product ranking failed: stated business capacity and duration should be preferred');
}
if (candidateTier({ titleRaw: '簡易トイレ 20回分 60回分 120回分' }, { slug: 'toilet-office' }) !== 'demoted') {
  issues.push('product ranking failed: variable-quantity toilets must be demoted');
}
if (toiletUseCount('簡易トイレ 20回分 60回分 120回分') !== null) {
  issues.push('product quantity parsing failed: selectable quantities must stay unknown');
}
if (hasAmbiguousToiletQuantity('簡易トイレ 100回分（1回分×100袋）')) {
  issues.push('product variant detection failed: fixed 100-pack must remain eligible');
}
if (hasAmbiguousToiletQuantity('簡易トイレ 100回分 1回分ずつ個包装')) {
  issues.push('product variant detection failed: fixed individually wrapped pack must remain eligible');
}
if (!hasAmbiguousToiletQuantity('選べる3サイズ 最大120回分 簡易トイレ')) {
  issues.push('product variant detection failed: selectable maximum quantity');
}
if (!hasAmbiguousToiletQuantity('防災セット 選べる3サイズ 最大120回分 簡易トイレ')) {
  issues.push('product variant detection failed: toilet variant must not depend on product-type order');
}
if (!titleShort('トイレ凝固剤のみ 100回分 10年保存').includes('トイレ用凝固剤')) {
  issues.push('product title classification failed: coagulant-only product label');
}

for (const file of files) {
  const html = fs.readFileSync(file, 'utf8');
  const relative = path.relative(root, file);
  if (/[ \t]+$/m.test(html)) issues.push(`${relative}: trailing whitespace found`);
  if ((html.match(/<h1[\s>]/g) || []).length !== 1) issues.push(`${relative}: H1 must appear once`);
  if (!html.includes('G-LN824MSD7X')) issues.push(`${relative}: GA4 tag missing`);
  if (!html.includes("trackEvent('rakuten_click'")) issues.push(`${relative}: Rakuten click tracking missing`);
  if (!html.includes("trackEvent('select_item'")) issues.push(`${relative}: GA4 select_item tracking missing`);
  if (!html.includes("trackEvent('view_item_list'")) issues.push(`${relative}: GA4 item-list tracking missing`);
  if (!html.includes("trackEvent('stock_plan_compare_click'")) issues.push(`${relative}: stock-plan comparison tracking missing`);
  if (!html.includes("trackEvent('stock_plan_view'")) issues.push(`${relative}: stock-plan landing tracking missing`);
  if (!html.includes("trackEvent('hero_path_select'")) issues.push(`${relative}: hero path tracking missing`);
  if (!html.includes("trackEvent('matched_candidate_view'")) issues.push(`${relative}: matched-candidate tracking missing`);
  if (!html.includes('index: params.product_position ? params.product_position - 1')) issues.push(`${relative}: GA4 item index must be zero-based`);
  const rakutenAnchors = [...html.matchAll(/<a\b[^>]*href="[^"]*hb\.afl\.rakuten\.co\.jp[^"]*"[^>]*>/g)].map((match) => match[0]);
  for (const anchor of rakutenAnchors) {
    if (!/data-variable-price="(?:true|false)"/.test(anchor)) {
      issues.push(`${relative}: Rakuten link missing variable-price disclosure marker`);
    }
  }
  for (const anchor of rakutenAnchors) {
    const position = Number(anchor.match(/data-product-position="(\d+)"/)?.[1] || 0);
    if (!position) issues.push(`${relative}: Rakuten link missing a positive product position`);
    if (/\/pages\//.test(relative.replace(/\\/g, '/')) && !/data-product-category="[^"]+"/.test(anchor)) {
      issues.push(`${relative}: Rakuten link has an empty product category`);
    }
  }
  if (rakutenAnchors.length) {
    const disclosureIndex = html.indexOf('このサイトにはアフィリエイト広告を含みます。');
    const firstRakutenIndex = html.indexOf(rakutenAnchors[0]);
    if (disclosureIndex < 0 || disclosureIndex > firstRakutenIndex) issues.push(`${relative}: affiliate disclosure missing before product links`);
  }
  if (!/<title>[^<]+<\/title>/.test(html)) issues.push(`${relative}: title missing`);
  if (!/<meta name="description" content="[^"]+">/.test(html)) issues.push(`${relative}: description missing`);
  const description = html.match(/<meta name="description" content="([^"]+)">/)?.[1] || '';
  if (description.length < 70) issues.push(`${relative}: description is too short for a useful summary`);
  if (!/<link rel="canonical" href="[^"]+">/.test(html)) issues.push(`${relative}: canonical missing`);
  if (!/<meta property="og:title" content="[^"]+">/.test(html)) issues.push(`${relative}: OGP title missing`);
  if (!/<meta property="og:description" content="[^"]+">/.test(html)) issues.push(`${relative}: OGP description missing`);
  if (!/<meta property="og:url" content="[^"]+">/.test(html)) issues.push(`${relative}: OGP URL missing`);
  if (!/<meta name="twitter:card" content="[^"]+">/.test(html)) issues.push(`${relative}: Twitter Card missing`);
  if (relative.replace(/\\/g, '/').startsWith('topics/')) {
    const h1 = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/)?.[1]?.replace(/<[^>]+>/g, '').trim() || '';
    if (h1.endsWith('比較')) issues.push(`${relative}: topic H1 must answer an informational intent rather than duplicate a comparison page`);
  }
  if (forbidden.test(html)) issues.push(`${relative}: production-side wording found`);
  if (/"@type"\s*:\s*"Person"/.test(html)) issues.push(`${relative}: personal publisher or author structured data is not allowed`);
  if (/運営者\s*[:：]/.test(html)) issues.push(`${relative}: personal operator label is not allowed`);
  if (/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i.test(html)) issues.push(`${relative}: public email address is not allowed`);
  if (/https?:\/\/[^/"']+\.github\.io(?:\/|["'])/i.test(html)) issues.push(`${relative}: personal GitHub Pages URL is not allowed`);
  if (/<<<<<<<|=======|>>>>>>>/.test(html)) issues.push(`${relative}: conflict marker found`);
  if (relative !== 'site-policy.html') {
    if (!html.includes('source-references')) issues.push(`${relative}: public source section missing`);
    if (!html.includes('www.bousai.go.jp')) issues.push(`${relative}: Cabinet Office citation missing`);
    if (!html.includes('https://www.bousai.go.jp/jishin/kitakukonnan/pdf/kitakukonnan_guideline.pdf')) {
      issues.push(`${relative}: current Cabinet Office commuter-stranding guideline missing`);
    }
    if (!html.includes('"citation":[')) issues.push(`${relative}: WebPage citation metadata missing`);
  }
  const marketSnapshotPages = new Set([
    'pages/toilet-office.html',
    'pages/portable-power-kaigo.html',
    'pages/office-bichiku.html'
  ]);
  if (marketSnapshotPages.has(relative.replace(/\\/g, '/'))) {
    if (!html.includes('data-market-snapshot=')) issues.push(`${relative}: listed-product snapshot missing`);
    if (!/掲載\d+商品の集計/.test(html)) issues.push(`${relative}: listed-product snapshot heading missing`);
    if (!html.includes('価格の中央値') || !html.includes('掲載価格の幅')) issues.push(`${relative}: listed-product price summary missing`);
  }
  if (relative.replace(/\\/g, '/') === 'pages/portable-power-kaigo.html') {
    if (!html.includes('https://www.nite.go.jp/jiko/chuikanki/press/2026fy/prs260715.html')) {
      issues.push(`${relative}: current NITE battery safety source missing`);
    }
  }
  if (relative.replace(/\\/g, '/') === 'pages/toilet-office.html') {
    if (!html.includes('https://www.meti.go.jp/policy/mono_info_service/mono/jyutaku/toirebichiku.html')) {
      issues.push(`${relative}: METI toilet stockpile source missing`);
    }
    if (!html.includes('1人あたり35回分（7日分）')) {
      issues.push(`${relative}: METI 35-use seven-day reference missing`);
    }
  }

  if (relative.replace(/\\/g, '/') === 'pages/toilet-office.html') {
    if (!html.includes('<th>利用人数</th><th>3日分</th><th>7日分</th>')) issues.push(`${relative}: business-size toilet quantity guide missing`);
    if (!html.includes('id="toiletEstimate">150回分')) issues.push(`${relative}: three-day toilet default missing`);
    if (!html.includes('回数・袋の構成を楽天で確認')) issues.push(`${relative}: toilet-specific CTA missing`);
    if (!html.includes('id="purchase-units"')) issues.push(`${relative}: purchase-unit section missing`);
    if (!html.includes('10・30・50人の購入単位を商品に当てはめる')) issues.push(`${relative}: purchase-unit heading missing`);
    if (!html.includes('10人・3日') || !html.includes('30人・3日') || !html.includes('50人・3日')) issues.push(`${relative}: purchase-unit business sizes missing`);
  }
  if (relative.replace(/\\/g, '/') === 'pages/portable-power-kaigo.html') {
    if (!html.includes('id="powerWatts"') || !html.includes('id="powerEstimate"')) issues.push(`${relative}: power capacity calculator missing`);
    const calculatorIndex = html.indexOf('id="quantity"');
    const powerCandidatesIndex = html.indexOf('id="power-candidates"');
    const powerComparisonIndex = html.indexOf('id="comparison"');
    if (!(calculatorIndex > 0 && powerCandidatesIndex > calculatorIndex && powerCandidatesIndex < powerComparisonIndex)) issues.push(`${relative}: calculator must lead directly to power candidates`);
    if (!html.includes('必要な容量から候補を絞る')) issues.push(`${relative}: power-specific main CTA missing`);
    if (!html.includes('id="powerMatchStatus"')) issues.push(`${relative}: power match/empty status missing`);
    if (!html.includes('容量（Wh）') || !html.includes('出力（W・商品名表記）')) issues.push(`${relative}: power-specific comparison columns missing`);
    if (!html.includes("trackEvent('power_calculator_use'")) issues.push(`${relative}: power calculator analytics missing`);
    if (!html.includes("slug==='portable-power-kaigo'")) issues.push(`${relative}: power product-fit ranking missing`);
    if (!html.includes('required_power_wh') || !html.includes('required_output_w')) issues.push(`${relative}: power-fit analytics dimensions missing`);
    if (!html.includes('W対応候補を楽天で確認')) issues.push(`${relative}: calculated power CTA missing`);
    if (!html.includes('出力・容量を楽天で確認')) issues.push(`${relative}: power-specific CTA missing`);
  }
  if (relative.replace(/\\/g, '/') === 'pages/restaurant-dansui.html') {
    if (!html.includes('断水時の判断順') || !html.includes('1. 営業可否') || !html.includes('4. 清掃・復旧')) issues.push(`${relative}: water-outage decision flow missing`);
    if (!/(?:用途・在庫|容量・個数・価格)を楽天で確認<\/a>/.test(html)) issues.push(`${relative}: water-outage-specific CTA missing`);
  }
  if (['pages/water-food-stock.html', 'pages/emergency-food-office.html', 'pages/toilet-office.html'].includes(relative.replace(/\\/g, '/'))) {
    if (!html.includes('id="purchase-checks"')) issues.push(`${relative}: purchase decision guide missing`);
  }
  if (['pages/water-food-stock.html', 'pages/emergency-food-office.html'].includes(relative.replace(/\\/g, '/'))) {
    if (!html.includes('販売単位の水量・食数') || !html.includes('単価は要確認') || !html.includes('送料・クーポン・ポイントは含みません') || !html.includes('10人・30人・50人・100人の3日分の目安')) issues.push(`${relative}: bounded unit comparison missing`);
  }

  for (const match of html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) {
    try {
      const data = JSON.parse(match[1]);
      const nodes = data['@graph'] || [data];
      for (const node of nodes) {
        if (node['@type'] === 'Product' && node.offers && !node.offers.availability) {
          issues.push(`${relative}: Product offer availability missing`);
        }
        if (node['@type'] === 'Product' && /ランキング|最安|送料無料|ポイント\s*\d*倍/.test(node.description || '')) {
          issues.push(`${relative}: Product JSON-LD description contains promotional marketplace copy`);
        }
      }
    } catch { issues.push(`${relative}: invalid JSON-LD`); }
  }

  for (const match of html.matchAll(/href="([^"]+)"/g)) {
    try {
      const url = new URL(match[1], `https://jigyousho-bousai.com/${relative.replaceAll('\\', '/')}`);
      if (url.hostname !== 'jigyousho-bousai.com' || !url.pathname.endsWith('.html')) continue;
      const linkedFile = path.resolve(root, url.pathname.replace(/^\//, ''));
      if (!knownFiles.has(linkedFile)) issues.push(`${relative}: broken internal link ${url.pathname}`);
    } catch { issues.push(`${relative}: invalid link ${match[1]}`); }
  }
}

for (const file of allHtmlFiles) {
  const relative = path.relative(root, file);
  const publicFile = path.join(projectRoot, relative);
  if (!fs.existsSync(publicFile)) {
    issues.push(`${relative}: generated file is missing from the public root`);
    continue;
  }
  if (fs.readFileSync(file).equals(fs.readFileSync(publicFile))) continue;
  issues.push(`${relative}: public root is out of sync with dist`);
}

for (const relative of ['downloads/jigyousho-bousai-checklist.csv']) {
  const generatedFile = path.join(root, relative);
  const publicFile = path.join(projectRoot, relative);
  if (!fs.existsSync(generatedFile)) {
    issues.push(`${relative}: generated download is missing`);
  } else if (!fs.existsSync(publicFile)) {
    issues.push(`${relative}: generated download is missing from the public root`);
  } else if (!fs.readFileSync(generatedFile).equals(fs.readFileSync(publicFile))) {
    issues.push(`${relative}: public download is out of sync with dist`);
  }
}

const data = JSON.parse(fs.readFileSync(path.join(projectRoot, 'data', 'products.json'), 'utf8'));
const expectedTypes = {
  'toilet-office': new Set(['toilet']),
  'water-food-stock': new Set(['water', 'food']),
  'emergency-food-office': new Set(['food']),
  'blackout-power': new Set(['power', 'mobile-power', 'lighting'])
};
function validateProductRecord(pageSlug, product) {
  const recordIssues = [];
  const required = ['productType', 'genreId', 'fetchedAt', 'sourceKeyword'];
  for (const field of required) {
    if (!product[field]) recordIssues.push(`missing ${field}`);
  }
  if (Object.prototype.hasOwnProperty.call(product, 'affiliateRate')) recordIssues.push('internal affiliateRate must not be public');
  const inferredType = detectProductType(product.titleRaw || product.name);
  if (product.productType !== inferredType) recordIssues.push(`stored type ${product.productType} differs from ${inferredType}`);
  const allowed = expectedTypes[pageSlug];
  if (allowed && !allowed.has(inferredType)) recordIssues.push(`mismatched type ${inferredType}`);
  return recordIssues;
}

const validSchemaFixture = {
  productType: 'water', genreId: '100316', fetchedAt: '2026-07-23T00:00:00.000Z',
  sourceKeyword: '長期保存水 事業所', titleRaw: '5年保存 天然水 2L'
};
const invalidSchemaFixture = { ...validSchemaFixture, productType: 'water', titleRaw: '給水タンク 10L' };
if (validateProductRecord('water-food-stock', validSchemaFixture).length) {
  issues.push('schemaVersion 2 validator rejected a valid fixture');
}
if (!validateProductRecord('water-food-stock', invalidSchemaFixture).some((item) => item.includes('mismatched type'))) {
  issues.push('schemaVersion 2 validator accepted an invalid fixture');
}
for (const page of data.pages || []) {
  const isChecklistTool = page.slug === 'bcp-stockpile-checklist';
  const requiredCount = isChecklistTool ? 0 : (['toilet-office', 'blackout-power', 'water-food-stock'].includes(page.slug) ? 12 : 8);
  if (!isChecklistTool && (page.products || []).length < requiredCount) issues.push(`${page.slug}: fewer than ${requiredCount} products`);
  const pageFile = path.join(root, 'pages', `${page.slug}.html`);
  const pageHtml = fs.existsSync(pageFile) ? fs.readFileSync(pageFile, 'utf8') : '';
  if (isChecklistTool) {
    if (!pageHtml.includes('data-stockpile-tool') || !pageHtml.includes('data-print-checklist') || !pageHtml.includes('data-download-checklist')) {
      issues.push(`${page.slug}: checklist tool controls missing`);
    }
    if (pageHtml.includes('"@type":"Product"')) issues.push(`${page.slug}: product schema must not be used without displayed products`);
  } else if (!['portable-power-kaigo', 'restaurant-dansui'].includes(page.slug)) {
    if (!pageHtml.includes('data-stock-plan="toilet"') || !pageHtml.includes('data-stock-plan="water_food"')) {
      issues.push(`${page.slug}: stock-plan comparison links missing`);
    }
    if (!pageHtml.includes('id="planSummary"') || !pageHtml.includes("target.searchParams.set('staff'")) {
      issues.push(`${page.slug}: stock-plan URL restoration missing`);
    }
  }
  if (!pageHtml.includes("var minimum=item[0]==='days' ? 1 : 0")) {
    issues.push(`${page.slug}: stock-plan day validation missing`);
  }
  const displayedIds = new Set([...pageHtml.matchAll(/data-product-id="([^"]+)"/g)].map((match) => match[1]));
  if (displayedIds.size < requiredCount) issues.push(`${page.slug}: fewer than ${requiredCount} displayed product candidates`);
  if (pageHtml.includes('data-affiliate-rate=') || pageHtml.includes('data-estimated-commission=')) {
    issues.push(`${page.slug}: internal affiliate value data leaked into the public page`);
  }
  for (const product of page.products || []) {
    if (hasVariablePrice(product) && displayedIds.has(product.itemCode)) {
      const marker = `data-product-id="${product.itemCode}"`;
      const start = pageHtml.indexOf(marker);
      const end = start >= 0 ? pageHtml.indexOf('>', start) : -1;
      const attrs = start >= 0 && end >= 0 ? pageHtml.slice(start, end) : '';
      if (!attrs.includes('data-variable-price="true"')) {
        issues.push(`${page.slug}: variable quantity lacks variable-price marker (${product.itemCode})`);
      }
      const graphs = [...pageHtml.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)]
        .flatMap(match => { const value = JSON.parse(match[1]); return value['@graph'] || [value]; });
      if (graphs.some(value => value['@type'] === 'Product' && value.offers?.url === product.url)) {
        issues.push(`${page.slug}: variable-price product has an exact Offer (${product.itemCode})`);
      }
    }
  }
  if (Number(data.schemaVersion || 0) >= 2) {
    for (const product of page.products || []) {
      for (const issue of validateProductRecord(page.slug, product)) {
        issues.push(`${page.slug}: ${product.itemCode || product.name} ${issue}`);
      }
    }
  }
}

const generatedClientScript = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
if (generatedClientScript.includes('estimated_commission_before_caps') || generatedClientScript.includes('affiliate_rate')) {
  issues.push('GA4 events must not expose internal affiliate rates or estimated commission');
}
if (!generatedClientScript.includes('variable_price')) issues.push('GA4 variable price event parameter missing');
if (!generatedClientScript.includes("sessionStorage.setItem(paidKitQualifiedKey,'1')")) {
  issues.push('paid-kit qualified view session deduplication missing');
}

const expectedSearchTitles = {
  'pages/office-bichiku.html': '法人向け防災備蓄のまとめ買い｜人数別の水と食料の発注予算',
  'pages/toilet-office.html': '会社の簡易トイレは何回分？10・30・50人の必要数と商品比較',
  'pages/blackout-power.html': '会社の停電対策用品比較｜ポータブル電源・ライト',
  'pages/water-food-stock.html': '会社の備蓄水は何ケース？保存水のケース単価と必要量',
  'pages/emergency-food-office.html': '法人向け非常食セット比較｜人数別の必要食数と発注費用',
  'pages/portable-power-kaigo.html': '介護施設向けポータブル電源比較｜容量・出力で選ぶ',
  'pages/restaurant-dansui.html': '給水タンク10L・20Lと断水対策用品比較｜飲食店の備え'
};
for (const [relative, expectedTitle] of Object.entries(expectedSearchTitles)) {
  const html = fs.readFileSync(path.join(root, relative), 'utf8');
  if (!html.includes(`<title>${expectedTitle} | 事業所防災ナビ</title>`)) {
    issues.push(`${relative}: search-intent title missing`);
  }
}

const comparisonPages = [
  'pages/office-bichiku.html',
  'pages/kitaku-konnansha.html',
  'pages/restaurant-dansui.html',
  'pages/hoikuen-bousai.html',
  'pages/toilet-office.html',
  'pages/earthquake-office.html',
  'pages/typhoon-office.html',
  'pages/blackout-power.html',
  'pages/water-food-stock.html',
  'pages/emergency-food-office.html',
  'pages/portable-power-kaigo.html'
];
const genericComparisonTitle = /^(?:\u9632\u707d\u30bb\u30c3\u30c8|\u975e\u5e38\u98df|\u4fdd\u5b58\u98df|\u4fdd\u5b58\u6c34|\u975e\u5e38\u7528\u30c8\u30a4\u30ec|\u30c8\u30a4\u30ec\u7528\u888b|\u30c8\u30a4\u30ec\u7528\u51dd\u56fa\u5264|\u7d66\u6c34\u7528\u54c1|\u885b\u751f\u7528\u54c1|\u5b89\u5168\u5bfe\u7b56\u7528\u54c1|\u975e\u5e38\u7528\u30e9\u30a4\u30c8|\u9632\u707d\u30e9\u30b8\u30aa|\u30dd\u30fc\u30bf\u30d6\u30eb\u96fb\u6e90|\u9632\u5bd2\u7528\u54c1|\u6d78\u6c34\u5bfe\u7b56\u7528\u54c1)$/;
for (const relative of comparisonPages) {
  const pagePath = path.join(root, relative);
  if (!fs.existsSync(pagePath)) {
    issues.push(`${relative}: comparison page missing`);
    continue;
  }
  const html = fs.readFileSync(pagePath, 'utf8');
  const names = [...html.matchAll(/data-product-name="([^"]+)"/g)].map((match) => match[1].trim());
  const uniqueNames = new Set(names);
  if (uniqueNames.size < 8) issues.push(`${relative}: fewer than 8 unique comparison products`);
  if (names.some((name) => genericComparisonTitle.test(name))) {
    issues.push(`${relative}: generic product name leaked into comparison`);
  }
}
const emergencyFoodRelative = 'pages/emergency-food-office.html';
const emergencyFoodPath = path.join(root, emergencyFoodRelative);
if (!fs.existsSync(emergencyFoodPath)) {
  issues.push(`${emergencyFoodRelative}: generated page missing`);
} else {
  const emergencyFoodHtml = fs.readFileSync(emergencyFoodPath, 'utf8');
  const emergencyFoodIds = new Set([...emergencyFoodHtml.matchAll(/data-product-id="([^"]+)"/g)].map((match) => match[1]));
  for (const marker of ['非常食セットに絞り', '人数×3食×日数', 'アレルギー表示', '30人の3日分なら270食', '人数別の備蓄量を見る']) {
    if (!emergencyFoodHtml.includes(marker)) issues.push(`${emergencyFoodRelative}: purchase-decision marker missing: ${marker}`);
  }
  if (emergencyFoodIds.size < 12) issues.push(`${emergencyFoodRelative}: fewer than 12 unique displayed products`);
  if ((emergencyFoodHtml.match(/"@type":"Product"/g) || []).length !== 12) issues.push(`${emergencyFoodRelative}: expected 12 Product schema entries`);
  if (!emergencyFoodHtml.includes('rel="nofollow sponsored noopener"')) issues.push(`${emergencyFoodRelative}: sponsored Rakuten links missing`);
  if (/野菜一日これ一本|野菜ジュース|190g(?:×|x)1本/.test(emergencyFoodHtml)) issues.push(`${emergencyFoodRelative}: single beverage leaked into food-set comparison`);
  const emergencyFoodNames = [...emergencyFoodHtml.matchAll(/data-product-name="([^"]+)"/g)].map((match) => match[1]);
  if (emergencyFoodNames.some((name) => /^(?:\u975e\u5e38\u98df|\u4fdd\u5b58\u98df)$/.test(name))) issues.push(`${emergencyFoodRelative}: generic food product name leaked into comparison`);
  if (new Set(emergencyFoodNames).size !== 12) issues.push(`${emergencyFoodRelative}: product names are not distinguishable`);
  for (const source of ['foodstock/chapter06.html', 'foodstock/imadoki/imadoki11.html']) {
    if (!emergencyFoodHtml.includes(source)) issues.push(`${emergencyFoodRelative}: food-specific public source missing: ${source}`);
  }
  if (emergencyFoodHtml.includes('1605hinanjo_toilet_guideline.pdf')) issues.push(`${emergencyFoodRelative}: unrelated toilet source leaked into citations`);
}

const officeHtml = fs.readFileSync(path.join(root, 'pages', 'office-bichiku.html'), 'utf8');
for (const marker of ['個人配布・共有・補充', '従業員ごとの配布セット', '水・食料の共有備蓄', '不足品の補充']) {
  if (!officeHtml.includes(marker)) issues.push('office-bichiku: procurement marker missing: ' + marker);
}
if ((officeHtml.match(/quick-pick-candidate/g) || []).length < 3) issues.push('office-bichiku: fewer than three procurement quick picks');

if (paidProductEnabled) {
  if (!fs.existsSync(paidProductPath)) {
    issues.push(`${paidProductRelative}: enabled paid-kit page was not generated`);
  } else {
    const html = fs.readFileSync(paidProductPath, 'utf8');
    const requiredMarkers = [
      'data-paid-kit-page',
      "trackEvent('paid_kit_offer_view'",
      "trackEvent('paid_kit_qualified_view'",
      "trackEvent('paid_kit_checkout_click'",
      'data-paid-kit-section="paid-kit-screens"',
      'data-paid-kit-section="paid-kit-conditions"',
      "document.visibilityState!=='visible'",
      'assets/paid-kit/basic-input.png',
      'assets/paid-kit/inventory-gap.png',
      'assets/paid-kit/inventory-ledger.png',
      'assets/paid-kit/order-candidates.png',
      'assets/paid-kit/approval-summary.png',
      'assets/paid-kit/expiry-management.png',
      '08 出典と確認',
      'id="planSummary"',
      'Microsoft Excel 2021',
      '動作保証外',
      '返品・不具合時の対応',
      `${Number(paidProduct.price || 0).toLocaleString('ja-JP')}円`
    ];
    for (const marker of requiredMarkers) {
      if (!html.includes(marker)) issues.push(`${paidProductRelative}: missing ${marker}`);
    }
    if (!/data-paid-kit-checkout="true"[^>]+href=|href="[^"]+"[^>]+data-paid-kit-checkout="true"/.test(html)) {
      issues.push(`${paidProductRelative}: checkout CTA missing`);
    }
    try {
      const checkout = new URL(paidProductCheckoutUrl);
      if (checkout.protocol !== 'https:') issues.push(`${paidProductRelative}: checkout URL must use HTTPS`);
      if (!paidProductAllowedHosts.includes(checkout.hostname.toLowerCase())) issues.push(`${paidProductRelative}: checkout host is not allowed`);
      if (!isApprovedBaseProductUrl(checkout)) issues.push(`${paidProductRelative}: checkout URL is not a standard BASE product page URL`);
      if (paidProduct.published && isPlaceholderCheckoutHost(checkout.hostname)) {
        issues.push(`${paidProductRelative}: published checkout URL uses a placeholder host`);
      }
    } catch { issues.push(`${paidProductRelative}: checkout URL is invalid`); }
    if (paidProduct.published && /<meta name="robots" content="noindex/.test(html)) {
      issues.push(`${paidProductRelative}: published page must be indexable`);
    }
    if (!paidProduct.published && !/<meta name="robots" content="noindex,nofollow">/.test(html)) {
      issues.push(`${paidProductRelative}: preview page must be noindex`);
    }
  }
} else if (fs.existsSync(paidProductPath)) {
  issues.push(`${paidProductRelative}: unpublished paid-kit page must not be generated`);
}

for (const name of ['basic-input.png', 'inventory-gap.png', 'inventory-ledger.png', 'order-candidates.png', 'approval-summary.png', 'expiry-management.png']) {
  const asset = path.join(root, 'assets', 'paid-kit', name);
  if (!fs.existsSync(asset) || fs.statSync(asset).size < 10000) issues.push(`assets/paid-kit/${name}: missing or unexpectedly small`);
}
const homeHtml = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const homeHasPaidKit = homeHtml.includes('data-paid-kit-offer="true"');
if (paidProductEnabled && !homeHasPaidKit) issues.push('index.html: enabled paid-kit link missing');
if (!paidProductEnabled && homeHasPaidKit) issues.push('index.html: unpublished paid-kit link must be absent');

const quantityGuideRelative = 'pages/office-stockpile-quantity.html';
const quantityGuidePath = path.join(root, quantityGuideRelative);
if (!fs.existsSync(quantityGuidePath)) {
  issues.push(`${quantityGuideRelative}: missing`);
} else {
  const quantityGuideHtml = fs.readFileSync(quantityGuidePath, 'utf8');
  const requiredQuantityMarkers = [
    '<link rel="canonical" href="https://jigyousho-bousai.com/pages/office-stockpile-quantity.html">',
    '<h1>会社の防災備蓄量を計算する</h1>',
    'id="procurement"',
    'id="procurementTotal"',
    'data-procurement="water"',
    'data-procurement="food"',
    'data-procurement="toilet"',
    'data-procurement="blankets"',
    '<th scope="row">10人</th><td>90L</td><td>90食</td><td>150回</td>',
    '<th scope="row">30人</th><td>270L</td><td>270食</td><td>450回</td>',
    '<th scope="row">50人</th><td>450L</td><td>450食</td><td>750回</td>',
    '<th scope="row">100人</th><td>900L</td><td>900食</td><td>1,500回</td>',
    '"@type":"FAQPage"',
    '保存水・非常食を比較',
    '簡易トイレを比較'
  ];
  for (const marker of requiredQuantityMarkers) {
    if (!quantityGuideHtml.includes(marker)) issues.push(`${quantityGuideRelative}: missing ${marker}`);
  }
  const quantityProductCards = quantityGuideHtml.match(/<article class="card product(?:\s|\")/g) || [];
  const quantityProductIds = [...quantityGuideHtml.matchAll(/<article class="card product[\s\S]*?data-product-id="([^"]+)"[\s\S]*?<\/article>/g)].map((match) => match[1]);
  const pageProducts = slug => data.pages.find(page=>page.slug===slug)?.products || [];
  const expectedQuantityIds = [...new Set([
    ...procurementCandidates(pageProducts('water-food-stock'),'water'),
    ...procurementCandidates(pageProducts('emergency-food-office'),'food'),
    ...procurementCandidates(pageProducts('toilet-office'),'toilet')
  ].map(candidate=>candidate.product.itemCode).concat(pageProducts('office-bichiku').filter(product=>product.productType==='disaster-set').slice(0,2).map(product=>product.itemCode)))];
  if (quantityProductCards.length !== expectedQuantityIds.length) issues.push(`${quantityGuideRelative}: direct product card count differs from safe candidates`);
  if (JSON.stringify(quantityProductIds) !== JSON.stringify(expectedQuantityIds)) issues.push(`${quantityGuideRelative}: tracked product cards differ from safe candidates`);
  if (new Set(quantityProductIds).size !== quantityProductIds.length) issues.push(`${quantityGuideRelative}: duplicate direct products found`);
  if ((quantityGuideHtml.match(/<article class="card product[\s\S]*?<img /g) || []).length !== expectedQuantityIds.length) issues.push(`${quantityGuideRelative}: every direct product needs an image`);
  if (!quantityGuideHtml.includes('数量・価格を楽天で確認')) issues.push(`${quantityGuideRelative}: direct Rakuten CTA missing`);
  if (!quantityGuideHtml.includes('"@type":"ItemList"')) issues.push(`${quantityGuideRelative}: ItemList schema missing`);
  if ((quantityGuideHtml.match(/"@type":"Product"/g) || []).length !== expectedQuantityIds.length) issues.push(`${quantityGuideRelative}: Product schema must match direct products`);
}
if (!homeHtml.includes('href="https://jigyousho-bousai.com/pages/office-stockpile-quantity.html"')) {
  issues.push('index.html: quantity guide internal link missing');
}

const robots = fs.readFileSync(path.join(root, 'robots.txt'), 'utf8');
if (!/User-agent: OAI-SearchBot\s+Allow: \//.test(robots)) issues.push('robots.txt: OAI-SearchBot is not explicitly allowed');
if (!/User-agent: ChatGPT-User\s+Allow: \//.test(robots)) issues.push('robots.txt: ChatGPT-User is not explicitly allowed');
if (!robots.includes(`Sitemap: https://jigyousho-bousai.com/sitemap.xml`)) issues.push('robots.txt: sitemap declaration missing');
const indexNowKeyPath = path.join(root, `${indexNow.key}.txt`);
if (!fs.existsSync(indexNowKeyPath) || fs.readFileSync(indexNowKeyPath, 'utf8').trim() !== indexNow.key) {
  issues.push('IndexNow key file is missing or invalid');
}
const sitemap = fs.readFileSync(path.join(root, 'sitemap.xml'), 'utf8');
const deployStatusPath = path.join(root, 'deploy-status.json');
if (!fs.existsSync(deployStatusPath)) {
  issues.push('deploy-status.json: missing');
} else {
  const deployStatus = JSON.parse(fs.readFileSync(deployStatusPath, 'utf8'));
  const expectedSitemapHash = crypto.createHash('sha256').update(sitemap).digest('hex');
  const generatedFiles = [];
  function collectGeneratedFiles(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolutePath = path.join(directory, entry.name);
      if (entry.isDirectory()) collectGeneratedFiles(absolutePath);
      else if (entry.name !== 'deploy-status.json') generatedFiles.push(absolutePath);
    }
  }
  collectGeneratedFiles(root);
  const contentHash = crypto.createHash('sha256');
  for (const file of generatedFiles.sort()) {
    contentHash.update(path.relative(root, file).split(path.sep).join('/'));
    contentHash.update('\0');
    contentHash.update(fs.readFileSync(file));
    contentHash.update('\0');
  }
  if (deployStatus.buildId !== contentHash.digest('hex')) issues.push('deploy-status.json: buildId does not match generated files');
  if (deployStatus.sitemapSha256 !== expectedSitemapHash) issues.push('deploy-status.json: sitemap hash mismatch');
}
const paidProductCanonical = `https://jigyousho-bousai.com/pages/${paidProduct.slug}.html`;
if (paidProduct.published && !sitemap.includes(paidProductCanonical)) issues.push('sitemap.xml: published paid-kit page missing');
if (!paidProduct.published && sitemap.includes(paidProductCanonical)) issues.push('sitemap.xml: unpublished paid-kit page must be absent');
const llmsPath = path.join(root, 'llms.txt');
if (!fs.existsSync(llmsPath)) {
  issues.push('llms.txt: missing');
} else {
  const llms = fs.readFileSync(llmsPath, 'utf8');
  if (!llms.startsWith('# 事業所防災ナビ\n')) issues.push('llms.txt: title or format is invalid');
  if (/<\?xml|<urlset/i.test(llms)) issues.push('llms.txt: must not contain sitemap XML');
  const sitemapUrls = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => match[1]);
  for (const url of sitemapUrls) {
    if (!llms.includes(url)) issues.push(`llms.txt: missing ${url}`);
  }
  if (!llms.includes('価格、在庫、レビュー、商品仕様は変動します')) issues.push('llms.txt: product information caution missing');
}

if (issues.length) {
  console.error(issues.join('\n'));
  process.exit(1);
}

console.log(`Site verification passed: ${files.length} HTML files`);
