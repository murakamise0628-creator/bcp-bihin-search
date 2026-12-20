const fs = require('fs');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { procurementEstimate, selectPurchasePlan } = require('./procurement-estimate');
const { comparisonUnit } = require('./comparison-unit');
const { procurementCandidates } = require('./procurement-candidates.cjs');
const { totalPowerWatts } = require('./power-load.cjs');
const { isSupplementalCandy, nurseryPurpose, nurseryGroups, nurseryPreparation, nurseryFoodKind } = require('./nursery-comparison.cjs');
const { restaurantPurpose, restaurantGroups, containerFacts } = require('./water-container-comparison.cjs');
const { displayProductName } = require('./display-product-name.cjs');
const { amazonOfferFor, amazonClickParams } = require('./amazon-links.cjs');
const {
  hasAmbiguousToiletQuantity,
  hasVariablePrice,
  toiletUseCount,
  titleShort,
  productDisplayTitle,
  matchesPageType,
  candidateTier,
  prioritizeProductVariety,
  decisionFacts,
  decisionSummary,
  isExcluded,
  isToiletPurchaseCandidate,
  isEmergencyFoodSetCandidate
} = require('./fetch-products');
const { isApprovedBaseProductUrl } = require('./paid-checkout-url.cjs');

const root = path.resolve(__dirname, '..');
const dist = path.join(root, 'dist');
const siteUrl = (process.env.SITE_URL || 'https://jigyousho-bousai.com').replace(/\/$/, '');
const gaMeasurementId = 'G-LN824MSD7X';
const dataPath = path.join(root, 'data', 'products.json');
const keywordsPath = path.join(root, 'data', 'keywords.csv');
const paidProductPath = path.join(root, 'data', 'paid-product.json');
const indexNowPath = path.join(root, 'data', 'indexnow.json');
const paidProductPreview = process.env.PAID_KIT_PREVIEW === '1';
const amazonConfigPath = path.join(root, 'data', 'amazon-links.json');
const amazonConfig = fs.existsSync(amazonConfigPath) ? JSON.parse(fs.readFileSync(amazonConfigPath, 'utf8')) : { enabled: false };
const amazonDisclosure = 'Amazonのアソシエイトとして、事業所防災ナビは適格販売により収入を得ています。';

const data = fs.existsSync(dataPath)
  ? JSON.parse(fs.readFileSync(dataPath, 'utf8'))
  : { generatedAt: new Date().toISOString(), pages: [] };
// Recompute derived facts from the original title when rendering cached API data.
for (const page of data.pages) {
  page.products = (page.products || []).filter((product) => !isExcluded(product)).map((product) => {
    const facts = decisionFacts(product);
    return { ...product, productType: facts.productType, decisionFacts: facts };
  });
}
const editorialUpdatedAt = '2026-08-03T00:00:00+09:00';
const contentUpdatedIso = new Date(Math.max(
  Number.isFinite(Date.parse(data.generatedAt)) ? Date.parse(data.generatedAt) : 0,
  Date.parse(editorialUpdatedAt)
)).toISOString();
const paidProduct = fs.existsSync(paidProductPath)
  ? JSON.parse(fs.readFileSync(paidProductPath, 'utf8'))
  : { published: false, slug: 'stockpile-management-kit', name: '', price: 0, checkoutUrl: '' };
const indexNow = JSON.parse(fs.readFileSync(indexNowPath, 'utf8'));
if (!/^[A-Za-z0-9-]{8,128}$/.test(indexNow.key || '')) throw new Error('IndexNow key format is invalid.');
if (!paidProductPreview && indexNow.host !== new URL(siteUrl).hostname) throw new Error('IndexNow host must match SITE_URL.');
const paidProductEnabled = paidProduct.published || paidProductPreview;
const paidProductCheckoutUrl = process.env.PAID_KIT_CHECKOUT_URL || paidProduct.checkoutUrl || '';
const paidProductAllowedHosts = (process.env.PAID_KIT_ALLOWED_HOSTS || '')
  .split(',')
  .map((host) => host.trim().toLowerCase())
  .filter(Boolean)
  .concat(Array.isArray(paidProduct.allowedCheckoutHosts) ? paidProduct.allowedCheckoutHosts.map((host) => String(host).toLowerCase()) : []);
function isPlaceholderCheckoutHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return /(^|\.)(example(?:\.(?:com|net|org))?|localhost|invalid|test)$/.test(host) || net.isIP(host) !== 0;
}
if (typeof paidProduct.published !== 'boolean') throw new Error('Paid kit published must be a boolean.');
if (typeof paidProduct.name !== 'string' || !paidProduct.name.trim()) throw new Error('Paid kit name is required.');
if (!Number.isInteger(paidProduct.price) || paidProduct.price <= 0) throw new Error('Paid kit price must be a positive integer.');
if (!/^[a-z0-9-]+$/.test(paidProduct.slug || '')) {
  throw new Error('Paid kit slug must contain only lowercase letters, numbers, and hyphens.');
}
if (paidProductEnabled) {
  let checkout;
  try { checkout = new URL(paidProductCheckoutUrl); } catch { throw new Error('Paid kit checkout URL is invalid.'); }
  if (checkout.protocol !== 'https:') throw new Error('Paid kit checkout URL must use HTTPS.');
  if (!paidProductAllowedHosts.length || !paidProductAllowedHosts.includes(checkout.hostname.toLowerCase())) {
    throw new Error('Paid kit checkout host is not explicitly allowed.');
  }
  if (!isApprovedBaseProductUrl(checkout)) {
    throw new Error('Paid kit checkout URL must be a standard BASE product page URL.');
  }
  if (paidProduct.published && isPlaceholderCheckoutHost(checkout.hostname)) {
    throw new Error('Paid kit checkout URL cannot use a placeholder host when published.');
  }
}

function parseCsv(text) {
  const [headerLine, ...lines] = text.trim().split(/\r?\n/);
  const headers = headerLine.split(',');
  return lines.filter(Boolean).map((line) => {
    const cells = line.split(',');
    return Object.fromEntries(headers.map((h, i) => [h, cells[i] || '']));
  });
}

const keywordRows = fs.existsSync(keywordsPath) ? parseCsv(fs.readFileSync(keywordsPath, 'utf8')) : [];
const dataPagesBySlug = new Map((data.pages || []).map((page) => [page.slug, page]));
data.pages = keywordRows.map((row) => ({ ...row, ...(dataPagesBySlug.get(row.slug) || {}), products: dataPagesBySlug.get(row.slug)?.products || [] }));

const emergencyFoodPage = data.pages.find((page) => page.slug === 'emergency-food-office');
if (emergencyFoodPage && emergencyFoodPage.products.length < 12) {
  const seenFood = new Set();
  const foodCandidates = [...dataPagesBySlug.values()]
    .flatMap((page) => page.products || [])
    .filter((product) => isEmergencyFoodSetCandidate(product) && product.image && product.url && Number(product.price || 0) > 0)
    .filter((product) => {
      const key = product.itemCode || product.url;
      if (!key || seenFood.has(key)) return false;
      seenFood.add(key);
      return true;
    })
    .sort((a, b) => (Number(b.reviewCount || 0) - Number(a.reviewCount || 0)) || (Number(b.reviewAverage || 0) - Number(a.reviewAverage || 0)));
  emergencyFoodPage.products = foodCandidates.slice(0, 12);
  emergencyFoodPage.derivedFrom = 'existing-food-products';
}

const requiredNotice = '価格、在庫、レビュー、商品仕様は変わります。購入前に販売ページで最新情報を確認してください。医療機器、介護機器、食品アレルギー、施設運用に関わる備蓄は、メーカー、専門業者、施設管理者に確認してください。';

const publicSources = {
  workplaceGuideline: {
    title: '災害発生時における大規模な帰宅困難者等の発生への対策に関するガイドライン',
    publisher: '内閣府 防災情報のページ',
    url: 'https://www.bousai.go.jp/jishin/kitakukonnan/pdf/kitakukonnan_guideline.pdf',
    note: '3日分の備蓄、水1人1日3L、主食1人1日3食、毛布1人1枚、外部の帰宅困難者分の上乗せなどの考え方を確認できます。'
  },
  toiletGuideline: {
    title: '避難所におけるトイレの確保・管理ガイドライン',
    publisher: '内閣府 防災情報のページ',
    url: 'https://www.bousai.go.jp/taisaku/hinanjo/pdf/1605hinanjo_toilet_guideline.pdf',
    note: '携帯・簡易トイレの備蓄日数や、使用・管理時に確認する項目を確認できます。'
  },
  toiletStockpileGuide: {
    title: 'トイレ備蓄 忘れていませんか',
    publisher: '経済産業省',
    url: 'https://www.meti.go.jp/policy/mono_info_service/mono/jyutaku/toirebichiku.html',
    note: '災害時用トイレについて、1人あたり35回分（7日分）の備蓄例を確認できます。'
  },
  foodStockGuide: {
    title: '災害時に備えた食品ストックガイド',
    publisher: '農林水産省',
    url: 'https://www.maff.go.jp/j/zyukyu/foodstock/chapter06.html',
    note: 'アルファ米などの調理方法や、調理器具を使わずに食べられる食品の特徴を確認できます。'
  },
  foodAllergyGuide: {
    title: 'アレルギーの方こそローリングストック',
    publisher: '農林水産省',
    url: 'https://www.maff.go.jp/j/zyukyu/foodstock/imadoki/imadoki11.html',
    note: '食物アレルギーに配慮した備蓄食品と、原材料表示を確認する考え方を確認できます。'
  },
  nurseryMealPlan: {
    title: '保育所・認定こども園 災害時食事提供ステップアップガイド',
    publisher: '大阪府泉佐野保健所',
    url: 'https://www.pref.osaka.lg.jp/documents/22910/guid.pdf',
    note: '災害時の献立、調理・配膳手順を確認できる保育施設向け資料（2018年）。備蓄日数や提供方法は地域と園の計画に合わせて確認してください。'
  },
  nurseryFoodGuide: {
    title: '要配慮者のための災害時に備えた食品ストックガイド',
    publisher: '農林水産省',
    url: 'https://www.maff.go.jp/j/zyukyu/foodstock/guidebook.html',
    note: '乳幼児などの食べ方に合わせた備蓄の参考資料です。家庭向けの資料であり、園の備蓄基準を定めるものではありません。'
  },
  nurseryAllergyGuide: {
    title: '食物アレルギー表示について',
    publisher: '消費者庁',
    url: 'https://www.caa.go.jp/policies/policy/food_labeling/food_sanitation/allergy/',
    note: 'アレルギー表示の制度と確認方法。商品の現物表示と園児ごとの除去対象を照合してください。'
  },
  childChoking: {
    title: '子どもの窒息事故への注意喚起',
    publisher: '消費者庁',
    url: 'https://www.caa.go.jp/policies/policy/consumer_safety/caution/caution_015/',
    note: 'あめなどの食品がのどに詰まる危険についての注意喚起。備蓄食品も年齢や食べ方に合うか確認してください。'
  },
  stockpilePortal: {
    title: '東京都防災 備蓄ナビ',
    publisher: '東京都',
    url: 'https://www.bichiku.metro.tokyo.lg.jp/',
    note: '人数や条件から備蓄品と数量を考えるための公的な案内です。'
  },
  batterySafety: {
    title: '「リチウムイオン電池搭載製品」は3つのCで事故を防ぎましょう',
    publisher: '製品評価技術基盤機構（NITE）',
    url: 'https://www.nite.go.jp/jiko/chuikanki/press/2026fy/prs260715.html',
    note: 'ポータブル電源を含むリチウムイオン電池搭載製品の選び方、高温・衝撃・異常時の注意点を確認できます。'
  }
};

const pageNotes = {
  'portable-power-kaigo': {
    audience: '介護施設・小規模福祉施設',
    disasters: ['停電', '台風', '地震'],
    conclusion: '介護施設の停電対策は、止めたくない機器の消費電力（W）と使用時間から必要容量（Wh）を出し、定格出力と合わせて確認します。',
    mustHave: ['ポータブル電源', '充電ケーブル', 'LEDライト', '延長コード'],
    problem: '停電時にスマホ、照明、通信機器、見守り機器の電源を最低限確保したい施設向けです。',
    checks: ['容量はWh表記で見る', '出力W数が使う機器に足りるか確認', '保管場所で持ち運べる重量か見る', '長期保管時の充電管理がしやすいものを選ぶ'],
    avoid: '医療機器や生命維持に関わる機器への利用可否は、必ずメーカーや専門業者に確認してください。',
    related: ['office-bichiku', 'hoikuen-bousai', 'kitaku-konnansha'],
    faq: [
      ['必要な容量（Wh）はどう計算しますか？', '使う機器の消費電力（W）に使用時間を掛け、変換ロスや余裕分を加えて見積もります。定格出力（W）が機器の起動時電力を上回るかも確認します。'],
      ['機器を複数台使う場合、消費電力はどう計算しますか？', '同時に使う各機器の消費電力（W）に台数を掛け、それぞれを合計します。このページでは3種類まで入力して合計Wを容量計算に反映できます。消費電力は機器の表示や説明書で確認し、起動時電力、出力端子の上限、使う時間は別に確認してください。医療機器への適合を判断する計算ではありません。'],
      ['介護施設では何を優先しますか？', '照明、連絡手段、見守り機器、冷蔵が必要な物品などを施設内で洗い出し、生命やケアに関わる機器はメーカーや専門業者と別途確認します。'],
      ['医療機器に使えますか？', '医療機器への給電可否は商品ページの一般仕様だけで判断できません。機器メーカー、電源メーカー、施設の管理責任者に確認してください。'],
      ['保管中は何を点検しますか？', '充電残量、充電周期、ケーブル、保管温度、持ち出し経路を定期的に確認します。']
    ]
  },
  'office-bichiku': {
    audience: '小規模オフィス・士業事務所・店舗事務所',
    disasters: ['地震', '台風', '帰宅困難者'],
    conclusion: '小規模オフィスは、防災セット一式よりも水・食料・簡易トイレ・ライトを人数分で確認するのが先です。',
    mustHave: ['保存水', '非常食', '簡易トイレ', 'ライト', '衛生用品'],
    problem: '従業員が数時間から一晩待機する前提で、水、食料、ライト、トイレをまとめて確認したい事業所向けです。',
    checks: ['人数と待機時間から数量を決める', '水とトイレを食料より先に見る', '保管棚に収まるサイズか確認', '賞味期限の管理がしやすいセットを選ぶ'],
    avoid: '「防災セット一式」だけで安心せず、人数分に足りるかを確認します。',
    related: ['toilet-office', 'kitaku-konnansha', 'hoikuen-bousai'],
    faq: [
      ['何人分から用意すればいいですか？', '常時いる従業員数に加え、来客や一時滞在者を少し見込むと不足しにくくなります。'],
      ['最初に買うなら何ですか？', '水、簡易トイレ、ライト、非常食の順に確認すると、災害時の困りごとを減らしやすいです。']
    ]
  },
  'kitaku-konnansha': {
    audience: '駅近オフィス・商業施設・学習塾',
    disasters: ['地震', '帰宅困難者', '台風'],
    conclusion: '帰宅困難者対策は、移動用グッズよりも施設内で安全に待つための水・トイレ・防寒を優先します。',
    mustHave: ['保存水', '簡易トイレ', 'アルミブランケット', '非常食', 'ライト'],
    problem: '災害時にすぐ帰れない従業員・来訪者が出る場所で、待機用品を揃えるための比較ページです。',
    checks: ['滞在人数の最大値を決める', '水・簡易トイレ・防寒を優先', '配布しやすい個包装か見る', '棚卸ししやすい単位で選ぶ'],
    avoid: '帰宅支援グッズだけに寄せすぎず、施設内で待つ前提の備蓄を入れます。',
    related: ['office-bichiku', 'toilet-office', 'portable-power-kaigo'],
    faq: [
      ['帰宅困難者対策で不足しやすいものは？', '簡易トイレ、防寒用品、スマホ充電、飲料水が不足しやすいです。'],
      ['来客分も必要ですか？', '来客数を把握できる場合は最大滞在人数で計算します。読めない場合は、内閣府ガイドラインの例として従業員分の10％程度を上乗せして検討します。']
    ]
  },
  'restaurant-dansui': {
    audience: '飲食店・小規模厨房・テイクアウト店',
    disasters: ['断水', '台風', '地震'],
    conclusion: '飲食店の断水対策は、まず営業可否を判断し、飲料・調理、手指衛生、トイレ、清掃・復旧の用途ごとに必要品を分けます。',
    mustHave: ['保存水', '給水タンク', '手指消毒用品', '簡易トイレ', '使い捨て手袋'],
    problem: '店舗の断水に備える給水タンク・衛生用品・簡易トイレを、用途別に比べます。給水タンクは1個あたりの容量とセット個数を分け、運ぶ人、置き場所、飲用可否を確認してください。',
    checks: ['飲料水と衛生用水を分ける', '手指衛生用品を先に確保', '簡易トイレと消臭袋を見る', '営業継続ではなく安全確保を基準にする'],
    avoid: '給水容器や除菌シートをそろえても、営業できるとは限りません。手洗い・調理・洗浄に必要な水の確保と営業判断は、所管の保健所や施設の衛生管理手順に従ってください。',
    related: ['toilet-office', 'office-bichiku', 'kitaku-konnansha'],
    faq: [
      ['給水タンクは10Lと20L、どちらを選ぶとよいですか？', '水だけの重さは10Lで約10kg、20Lで約20kgで、容器の重さが加わります。一度に多く運ぶことだけで決めず、運ぶ人、距離、階段、台車の有無を確認してください。容量を分ける方法もありますが、運搬できる量は人や動線によって異なります。'],
      ['15Lの2個セットは、合計で何Lですか？', '1個あたり15Lの容器が2個入る販売単位なら、容量の合計は30Lです。1個15Lと合計30Lを区別し、選択式の商品や個数不明の商品は販売ページで確認してください。通常、給水タンクに水は入っていないため、水の確保も別に準備します。'],
      ['飲食店は断水時も営業できますか？', '給水タンクや衛生用品の購入だけでは営業可否は判断できません。飲料・調理、手洗い、器具洗浄、トイレに必要な水と衛生条件を確認し、所管の保健所や施設の衛生管理手順に従ってください。'],
      ['給水タンクを買えば、保存水の代わりになりますか？', '給水タンクは水を入れて運ぶための容器で、保存水そのものではありません。飲用可否、洗浄方法、保存条件をメーカーと自治体の案内で確認し、飲料水の備蓄とは分けて準備してください。'],
      ['断水中の手洗いはどうしますか？', '水を使わない手指衛生用品だけで代替できる場面と、流水が必要な作業を分け、自治体や保健所の案内に従ってください。'],
    ]
  },
  'hoikuen-bousai': {
    audience: '保育園・小規模園・一時預かり施設',
    disasters: ['地震', '台風', '停電', '断水'],
    conclusion: '保育園の備蓄は、園児が食べられるものを確認してから人数分をそろえます。',
    mustHave: ['保存水', '年齢に合う非常食・ミルク', 'おむつ・衛生用品', '防寒用品', '職員用の備蓄'],
    problem: '保育園の非常食・防災セットを、対象年齢、原材料、調理に必要な水や熱源、配布単位で比較します。園児用と職員用を分けて、足りない備蓄を確認してください。',
    checks: ['授乳・離乳食・幼児食を分け、普段の食事に合う候補を選ぶ', '「アレルギー対応」の表示だけで決めず、園児ごとに原材料を照合する', '停電・断水時にも準備できるか、水・熱源・食器の要否を確認する', '1箱の袋数と1袋の量を確認し、配布予定の食数から発注する', '到着時の賞味期限、保管温度、開封後の扱いを販売店に確認する'],
    avoid: '長期保存やレビューの高さだけでは、園児に合うかは判断できません。月齢や食事形態、個別のアレルギー対応を保護者・園の担当者と確認し、職員用の食料とは分けて発注してください。',
    related: ['emergency-food-office', 'water-food-stock', 'toilet-office', 'bcp-stockpile-checklist'],
    faq: [
      ['保育園の防災備蓄は何日分必要ですか？', '園の災害計画と自治体の案内を確認し、引き渡しまでの待機時間に応じて決めます。一律の日数だけで発注せず、園児と職員それぞれの人数、提供する食事の回数、個別食を整理してください。'],
      ['乳児と幼児の非常食は同じものでよいですか？', '月齢や食事形態が異なるため、一括で選ばないでください。授乳が必要な子、離乳食の子、幼児食の子に分け、普段使うミルクや食べ慣れた食品をもとに、対象年齢と準備方法を確認します。'],
      ['アレルギー対応の非常食なら全員に配れますか？', '表示だけで全員に配れるとは判断できません。園児ごとの原因食物と商品の最新の原材料表示を照合し、不明点はメーカーに確認してください。配布時に取り違えない保管・表示方法も決めておきます。'],
      ['園児30人に2回食事を出す場合、何食必要ですか？', '計算例では園児分は30人×2回で60食です。ただし、ミルク・離乳食・個別食は別に数え、職員分も追加します。商品の1袋が園児1人の1食分に相当するとは限らないため、内容量と配布方法を確認してください。'],
      ['停電・断水時の非常食は何を確認しますか？', 'そのまま食べられるか、水や湯を加える必要があるか、食べられるまでの時間を確認します。調理用の水、食器、衛生用品も別に数え、園で準備・配布できる方法か確認してから購入してください。']
    ]
  },
  'toilet-office': {
    audience: '事業所・店舗・施設管理者',
    disasters: ['断水', '地震', '台風'],
    conclusion: '簡易トイレは人数分ではなく回数分で確認します。1人1日5回を目安に、まず3日分、可能なら7日分まで計算します。',
    mustHave: ['凝固剤', '汚物袋', '防臭袋', '手袋', '目隠し用品'],
    problem: '会社の職員・来客が使う簡易トイレを、必要回数、凝固剤と処理袋の同梱数、購入点数、価格で比較します。初めてそろえるセットと、今ある備蓄の補充品を分けて確認してください。',
    checks: ['職員・来客・利用者の人数と日数から必要回数を計算する', '初回購入は凝固剤と処理袋の同梱数を確認し、単品の補充用品と分ける', '必要回数を1箱の回数で割り、端数を切り上げた購入点数と送料を確認する', '到着時の保存期限、箱サイズ、使用後の保管場所を確認する'],
    avoid: '人数分ではなく回数分で計算します。水や食料より不足が表面化しやすい用品です。',
    related: ['office-bichiku', 'restaurant-dansui', 'kitaku-konnansha'],
    faq: [
      ['会社の簡易トイレは何回分備蓄すればよいですか？', '職員・来客・利用者の合計人数×待機日数×1日5回を目安に計算します。10人・3日なら150回分、7日なら350回分です。経済産業省の案内では1人35回分・1週間の備蓄例を示しています。施設の滞在人数や利用状況に合わせて調整してください。'],
      ['100回分の簡易トイレは、何人・何日分ですか？', '1人1日5回で計算すると100回分は20人日で、10人なら2日分、5人なら4日分の目安です。利用回数には個人差があります。「100回分」という表記だけで判断せず、凝固剤と処理袋のそれぞれの同梱数を確認してください。'],
      ['凝固剤だけの商品とトイレセットはどう違いますか？', '凝固剤だけの商品では処理袋などを別に用意する必要があります。初めて購入する場合は凝固剤と処理袋がそろうセットかを確認してください。すでに備蓄がある場合は数量・使用条件を照合し、不足する袋や凝固剤は別に補充します。防臭袋や手袋の同梱も販売ページで確認してください。'],
      ['10人・3日分なら100回分の商品を何箱買いますか？', '現在庫がない計算例では、10人×3日×5回で150回分が目安です。100回分入りなら2箱で200回分になります。既存の備蓄が使える場合はその分を差し引き、凝固剤と処理袋が必要回数分そろうかを確認してください。販売ページで同じセット内容の価格・送料・在庫を確認してから発注します。'],
      ['防臭袋も使用回数と同じ枚数が必要ですか？', '処理袋と使用後の保管用袋は用途が異なり、製品によって構成や入れ方が違います。100回分セットでも防臭袋が100枚とは限りません。1袋に入れられる量、交換の目安、使用後の密閉・一時保管方法をメーカーの説明で確認し、職場の保管場所と合わせて購入枚数を決めてください。']
    ]
  },
  'earthquake-office': {
    audience: '会社・店舗・小規模事業所',
    disasters: ['地震', '帰宅困難者', '断水'],
    conclusion: '事業所の地震対策は、まず3日分を出発点に、水・簡易トイレ・非常食・ライト・防寒用品を人数と待機日数で確認します。地域条件により1週間分も検討します。',
    mustHave: ['保存水', '非常食', '簡易トイレ', 'ライト', '防寒用品'],
    problem: '地震で会社や店舗に従業員・来客が残る場面に備え、防災備蓄を比較するページです。帰宅困難者対策も合わせて確認します。',
    checks: ['水とトイレを先に数量計算する', '従業員と来客を分けて考える', '停電時のライトと充電も見る', '保管場所と期限管理を確認する'],
    avoid: '地震対策は防災セット名だけで選ばず、断水・停電・帰宅困難者を分けて備えます。',
    related: ['office-bichiku', 'toilet-office', 'kitaku-konnansha', 'water-food-stock'],
    faq: [
      ['会社の防災備蓄は何日分必要ですか？', 'まず3日分を出発点に、水、食料、簡易トイレ、毛布を人数分で確認します。地域リスクや物流の復旧見込みに応じて日数を増やします。'],
      ['地震対策で最初に揃えるものは？', '保存水、簡易トイレ、非常食、ライト、防寒用品を人数と日数で確認します。'],
      ['台風対策と地震対策で備えるものは違いますか？', '共通する備蓄もありますが、地震では断水・トイレ・帰宅困難者、台風では停電・浸水前の待機を特に見ます。']
    ]
  },
  'typhoon-office': {
    audience: '会社・店舗・施設管理者',
    disasters: ['台風', '大雨', '停電'],
    conclusion: '台風・大雨対策は、停電時の連絡手段、照明、水、簡易トイレ、浸水前の備えを分けて確認します。',
    mustHave: ['ポータブル電源', 'LEDライト', '保存水', '簡易トイレ', '給水用品'],
    problem: '台風や大雨で出勤・帰宅が難しくなる会社、店舗、施設向けに、防災用品を比較するページです。',
    checks: ['停電時の照明と通信を確認', '水とトイレを待機人数で計算', '台風前に配送が間に合うか見る', '屋外対策用品と室内備蓄を分ける'],
    avoid: '営業継続を断定せず、従業員と来客が安全に待機できる備えを優先します。',
    related: ['blackout-power', 'office-bichiku', 'restaurant-dansui', 'kitaku-konnansha'],
    faq: [
      ['台風対策と地震対策で備えるものは違いますか？', '台風では停電や交通停止、地震では断水やトイレ不足が目立ちやすいです。水・トイレ・食料は共通して確認します。'],
      ['台風で停電した場合、まず必要なものは？', 'スマホ充電、照明、連絡手段を確保するため、電源とライトを先に確認します。'],
      ['店舗では何を準備すべきですか？', '従業員と来客の待機用に、水、簡易トイレ、ライト、衛生用品を用意する目安を確認します。']
    ]
  },
  'blackout-power': {
    audience: '事業所・介護施設・店舗',
    disasters: ['停電', '台風', '地震'],
    conclusion: '停電対策では、ポータブル電源のWh容量、出力W数、充電方法、保管管理のしやすさを先に比較します。',
    mustHave: ['ポータブル電源', 'LEDライト', '充電ケーブル', '延長コード', '乾電池'],
    problem: '停電時に会社、店舗、介護施設でスマホ、照明、通信機器を使うための電源用品を比較するページです。',
    checks: ['使う機器の消費電力を確認', 'Wh容量と出力W数を見る', 'リン酸鉄など電池方式を確認', '保管時の充電管理を決める'],
    avoid: '医療機器や介護機器に使えると断定せず、必ずメーカーや専門業者に確認します。',
    related: ['portable-power-kaigo', 'typhoon-office', 'earthquake-office', 'office-bichiku'],
    faq: [
      ['停電対策でまず必要なものは何ですか？', '照明、スマホ充電、連絡手段を確保する電源用品を先に確認します。'],
      ['介護施設でポータブル電源を選ぶときの注意点は？', '見守り機器や通信機器の消費電力、出力W数、保管時の充電管理を確認します。医療機器への利用可否は専門確認が必要です。'],
      ['WhとWは何が違いますか？', 'Whは使える電力量の目安、Wは同時に動かせる出力の目安です。両方を確認します。']
    ]
  },
  'water-food-stock': {
    audience: '会社・事業所・店舗',
    disasters: ['地震', '台風', '帰宅困難者'],
    conclusion: '保存水・非常食は、人数と待機日数から水は1人1日3L、食料は1人1日3食を目安に確認します。',
    mustHave: ['保存水', '非常食', 'アルファ米', '個包装食', '配布しやすいセット'],
    problem: '会社や事業所で必要な水量と食数を同時に出し、保存水と非常食をまとめて確認するページです。非常食セットの商品選定は専用ページで詳しく比較できます。',
    checks: ['人数と日数で必要量を見る', '保存年数と期限管理を見る', 'アレルギー表示を確認', '配布しやすい個包装か見る'],
    avoid: '食料だけを先に揃えず、水、簡易トイレ、防寒も合わせて確認します。',
    related: ['emergency-food-office', 'office-bichiku', 'earthquake-office', 'kitaku-konnansha', 'hoikuen-bousai'],
    faq: [
      ['会社の防災備蓄は何日分必要ですか？', 'まず3日分を出発点に、従業員と来客の人数から必要量を確認します。地域や建物、物流の条件に応じて日数を増やします。'],
      ['保存水はどれくらい必要ですか？', '目安として1人1日3Lで計算します。来客や利用者がいる場合は上乗せします。'],
      ['非常食で注意することは？', '保存年数、アレルギー表示、配布しやすさ、食べるために水や加熱が必要かを確認します。']
    ]
  },
  'emergency-food-office': {
    audience: '会社・事業所・店舗の備蓄担当者',
    disasters: ['地震', '台風', '帰宅困難者'],
    conclusion: '非常食は、従業員と来客を含む人数に1日3食を掛け、まず3日分の食数を出してから箱数を比較します。',
    mustHave: ['3日分の食数', '保存年数', 'アレルギー表示', '調理に必要な水', '配布しやすい個包装'],
    problem: '会社や事業所で待機する人の非常食セットに絞り、食数、保存年数、調理方法、アレルギー表示から商品を比較するページです。保存水を含む全体量は別ページで確認できます。',
    checks: ['人数×3食×日数で必要食数を出す', '水や加熱が必要か確認する', '主食・おかず・甘味の偏りを見る', '箱サイズと賞味期限の管理方法を見る'],
    avoid: '保存年数だけで決めず、食べるために必要な水、加熱器具、食器、アレルギー表示まで確認します。',
    related: ['water-food-stock', 'office-stockpile-quantity', 'office-bichiku', 'kitaku-konnansha', 'hoikuen-bousai'],
    faq: [
      ['会社の非常食は何食必要ですか？', '1人1日3食を目安に、従業員と来客を含む人数へ待機日数を掛けます。30人の3日分なら270食が目安です。'],
      ['アルファ米は水がなくても食べられますか？', '商品により調理方法が異なります。多くは水またはお湯が必要なため、調理用水と待ち時間を販売ページで確認してください。'],
      ['非常食は何年保存を選べばいいですか？', '保存年数だけでなく、納品時の残存期間、棚卸し頻度、入れ替え方法を含めて選びます。'],
      ['アレルギー対応はどう確認しますか？', '原材料とアレルギー表示を商品ごとに確認し、対象者がいる施設ではメーカーや施設管理者と運用を決めてください。']
    ]
  },
  'bcp-stockpile-checklist': {
    audience: '事業所・店舗・施設管理者',
    disasters: ['地震', '台風', '停電', '断水', '帰宅困難者'],
    conclusion: '事業所防災備蓄は、水・食料・簡易トイレ・ライト・電源・衛生・防寒をチェックリスト化して不足を確認します。',
    mustHave: ['保存水', '非常食', '簡易トイレ', 'ライト', '電源', '衛生用品', '防寒用品'],
    problem: '会社や店舗の防災備蓄を、地震、台風、停電、断水、帰宅困難者の観点で漏れなく確認するためのページです。',
    checks: ['人数と日数を入力して目安を見る', '水・トイレ・食料を先に確認', '停電用品と衛生用品を追加', '保管場所と期限管理を決める'],
    avoid: 'チェックリストは目安です。施設運用や業界ルールに関わる備蓄は専門確認を行います。',
    related: ['earthquake-office', 'typhoon-office', 'water-food-stock', 'toilet-office', 'blackout-power'],
    faq: [
      ['事業所の簡易トイレは何回分必要ですか？', '目安として1人1日5回で計算します。利用者や来客がいる場合は上乗せします。'],
      ['会社の防災備蓄は何から確認しますか？', '水、簡易トイレ、非常食、ライト、電源、衛生用品、防寒用品の順で漏れを確認します。'],
      ['チェックリストだけで足りますか？', '目安として使い、建物条件、地域リスク、施設運用、アレルギー対応などは別途確認します。']
    ]
  }
};

const categoryDefinitions = [
  ['小規模オフィス向け防災備蓄', 'office-bichiku', '地震・台風で従業員が待機する前提の基本備蓄。', ['地震', '台風']],
  ['事業所向け簡易トイレ', 'toilet-office', '断水や排水不可に備える回数ベースの比較。', ['断水', '地震']],
  ['台風・大雨対策', 'typhoon-office', '停電・浸水前に確認したい電源と待機用品。', ['台風', '停電']],
  ['地震対策', 'earthquake-office', '水・トイレ・食料・防寒を優先する備蓄導線。', ['地震']],
  ['停電対策', 'blackout-power', 'スマホ、照明、通信機器の電源確保。', ['停電', '台風']],
  ['飲食店向け断水対策', 'restaurant-dansui', '衛生、トイレ、片付け用水を分けて確認。', ['断水']],
  ['保育園の非常食・防災備蓄', 'hoikuen-bousai', '対象年齢、原材料、水・加熱の要否、提供する食数を確認。', ['地震', '台風']],
  ['介護施設向けポータブル電源', 'portable-power-kaigo', '見守り、通信、照明の停電対策。', ['停電']],
  ['帰宅困難者対策', 'kitaku-konnansha', '施設内待機に必要な水・トイレ・防寒。', ['帰宅困難者', '地震']],
  ['保存水・非常食', 'water-food-stock', '人数と日数で不足を防ぐ基本備蓄。', ['地震', '台風']],
  ['会社向け非常食セット', 'emergency-food-office', '食数・保存年数・調理方法で選ぶ備蓄食。', ['地震', '帰宅困難者']],
  ['衛生用品・感染対策', 'restaurant-dansui', '断水時の手指衛生と片付け用品。', ['断水']],
  ['防寒・睡眠用品', 'kitaku-konnansha', '待機時の体温維持と休息用品。', ['帰宅困難者']],
  ['事業所防災備蓄チェックリスト', 'bcp-stockpile-checklist', '水・食料・トイレ・電源をまとめて点検。', ['BCP', '備蓄']]
];

const topicPages = [
  {
    slug: 'earthquake',
    title: '事業所の地震対策｜備蓄品と初動確認',
    lead: '地震後に会社や店舗で待機する前提で、水、簡易トイレ、食料、防寒、ライトを優先して確認します。',
    chips: ['地震', '水', '簡易トイレ', '帰宅困難者'],
    links: ['earthquake-office', 'office-bichiku', 'toilet-office', 'kitaku-konnansha', 'hoikuen-bousai'],
    mustHave: ['保存水', '簡易トイレ', '非常食', 'ライト', '防寒用品'],
    faq: [
      ['地震対策で最初に見るものは？', '水、簡易トイレ、ライト、非常食、防寒用品を人数と待機日数で確認するのが現実的です。'],
      ['会社の地震対策は家庭用セットで足りますか？', '人数が増えるため、家庭用セットだけでは不足しやすいです。回数や食数を見て比較してください。']
    ]
  },
  {
    slug: 'typhoon',
    title: '会社の台風・大雨対策｜停電・浸水への備え',
    lead: '台風や大雨では、停電、交通停止、浸水前の待機に備え、電源、ライト、水、衛生用品を確認します。',
    chips: ['台風', '大雨', '停電', '待機'],
    links: ['typhoon-office', 'blackout-power', 'portable-power-kaigo', 'office-bichiku', 'kitaku-konnansha', 'restaurant-dansui'],
    mustHave: ['ポータブル電源', 'LEDライト', '保存水', '簡易トイレ', '防水用品'],
    faq: [
      ['台風対策では何を優先しますか？', '停電時の連絡手段、照明、最低限の水とトイレを先に確認します。'],
      ['大雨前に買うものは？', '配送遅延が起きやすいため、直前ではなく平時に保管できる水、ライト、電源を見ておくと安心です。']
    ]
  },
  {
    slug: 'power-outage',
    title: '事業所の停電対策｜必要な電源と備蓄',
    lead: '停電時にスマホ、照明、通信機器、見守り機器を動かすため、容量と出力が分かる電源用品を比較します。',
    chips: ['停電', 'ポータブル電源', '照明', '通信'],
    links: ['blackout-power', 'portable-power-kaigo', 'office-bichiku', 'hoikuen-bousai'],
    mustHave: ['ポータブル電源', '充電ケーブル', 'LEDライト', '乾電池', '延長コード'],
    faq: [
      ['ポータブル電源は容量だけ見ればいいですか？', '容量Whに加えて、使う機器に必要な出力W数、充電方法、保管時の管理も確認します。'],
      ['停電対策で忘れやすいものは？', '充電ケーブル、延長コード、ライト、乾電池、通信手段の確認が抜けやすいです。']
    ]
  },
  {
    slug: 'water-outage',
    title: '事業所の断水対策｜飲料水・トイレ・衛生',
    lead: '断水時は飲料水だけでなく、トイレ、手指衛生、清掃用水、給水容器を分けて確認します。',
    chips: ['断水', 'トイレ', '衛生', '給水'],
    links: ['restaurant-dansui', 'toilet-office', 'water-food-stock', 'office-bichiku'],
    mustHave: ['保存水', '給水タンク', '簡易トイレ', '手指消毒', '使い捨て手袋'],
    faq: [
      ['会社の断水対策は、1人1日3Lの水で足りますか？', '3Lは飲用と簡単な調理用の目安で、湯せんや食品・食器を洗う水は別に必要です。厨房の洗浄、手洗い、清掃などに使う水量は施設の作業ごとに確認してください。3Lだけで店舗の業務全体をまかなえるとは限りません。'],
      ['給水タンクがあれば保存水は不要ですか？', '給水タンクは水を受け取り、運ぶための容器です。空の容器を買うだけでは飲料水の備蓄になりません。保存水と容器を分けて用意し、容器の飲用可否や洗浄方法、給水所からの運搬経路を確認してください。'],
      ['給水タンクは10Lと20L、どちらを選びますか？', '水だけの重さは10Lで約10kg、20Lで約20kgが目安で、容器の重さも加わります。運ぶ人、距離、階段、保管場所を先に確認し、容量と販売個数を分けて比較してください。'],
      ['断水時は衛生用品を買えば飲食店の営業を続けられますか？', '用品だけで営業可否は判断できません。調理、手洗い、食器の洗浄、トイレなどに必要な水と設備の状態を確認し、施設管理者や保健所などに相談してください。手指用と物品用の衛生用品も分けて確認します。']
    ]
  },
  {
    slug: 'commuter-stranding',
    title: '会社の帰宅困難者対策｜3日分の備蓄と待機',
    lead: '交通停止で従業員や来客が施設内に残る前提で、水、トイレ、防寒、スマホ充電を確認します。',
    chips: ['帰宅困難者', '待機', '防寒', '水'],
    links: ['kitaku-konnansha', 'office-bichiku', 'toilet-office', 'blackout-power', 'bcp-stockpile-checklist'],
    mustHave: ['保存水', '非常食', '簡易トイレ', 'アルミブランケット', '充電用品'],
    faq: [
      ['帰宅困難者対策は何人分必要ですか？', '従業員数に来客・利用者の最大滞在人数を加えます。人数を読めない場合は、内閣府ガイドラインの例として10％程度の上乗せも検討します。'],
      ['帰宅支援グッズだけで足りますか？', '施設内で安全に待つ時間が発生するため、水、トイレ、防寒、充電も確認します。']
    ]
  }
];

fs.rmSync(dist, { recursive: true, force: true });
fs.mkdirSync(dist, { recursive: true });
const assetsDir = path.join(root, 'assets');
if (fs.existsSync(assetsDir)) {
  fs.cpSync(assetsDir, path.join(dist, 'assets'), { recursive: true });
}

function esc(value) {
  return String(value || '').replace(/[&<>"]/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;'
  }[char]));
}

function yen(value) {
  const price = Number(value || 0);
  return price ? price.toLocaleString('ja-JP') + '円' : '価格確認';
}

function pageBySlug(slug) {
  return data.pages.find((page) => page.slug === slug);
}

function updatedDate() {
  return new Date(contentUpdatedIso).toLocaleDateString('ja-JP', { timeZone: 'Asia/Tokyo' });
}

function shortName(name, maxLength = 54) {
  const compact = String(name || '')
    .replace(/[【】\[\]■◆★☆◎〇○●◇<>＜＞＼／]/g, ' ')
    .replace(/送料無料|ポイント\d+倍|ランキング.{0,10}|セール|最安|激安|お買い物マラソン|スーパーSALE|クーポン|あす楽/g, ' ')
    .replace(/防災グッズ|災害対策|非常時|備蓄用品/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return compact.length > maxLength ? compact.slice(0, maxLength - 1) + '…' : compact;
}

function displayTitle(product, maxLength = 58) {
  const raw = product.titleRaw ? productDisplayTitle(product.titleRaw, product.summary || '', maxLength) : (product.titleShort || product.name || '');
  return shortName(displayProductName(product, raw, maxLength), maxLength);
}

function rawTitle(product) {
  return product.titleRaw || product.name || product.titleShort || '';
}

function productDecisionFacts(product) {
  const current = decisionFacts(product);
  return current.productType === 'toilet' ? current : (product.decisionFacts || current);
}

function productDecisionSummary(product, note = {}) {
  return decisionSummary(product, { slug: note.slug || '' });
}

function extractSpec(product) {
  const facts = productDecisionFacts(product);
  if (hasAmbiguousToiletQuantity(product)) return '販売ページで数量を確認';
  const name = String(rawTitle(product));
  const years = name.match(/(\d{1,2})年保存/);
  const toiletCount = facts.toiletUses;
  const wh = facts.powerWh;
  const liters = name.match(/(?:^|[^0-9])((?:0\.\d+)|(?:[1-9]\d*(?:\.\d+)?))\s*L(?:[^A-Za-z]|$)/i);
  if (toiletCount) return `${toiletCount}回分`;
  if (wh) return facts.outputW ? `${wh}Wh / ${facts.outputW}W` : `${wh}Wh`;
  if (liters) return `${liters[1]}L`;
  if (years) return `${years[1]}年保存`;
  return '商品ページで確認';
}

function storageYears(product) {
  const match = String(rawTitle(product)).match(/(\d{1,2})年保存/);
  return match ? `${match[1]}年` : '要確認';
}

function recommendedType(product, note) {
  const name = String(rawTitle(product));
  if (/トイレ|凝固|汚物|排泄|便/.test(name)) return '断水対策向け';
  if (/電源|Wh|バッテリー|蓄電|ランタン|ライト/.test(name)) return '停電対策向け';
  if (/水|ウォーター|給水/.test(name)) return '長期保存向け';
  if (/食|パン|ご飯|保存食|非常食|アルファ米/.test(name)) return '長期保存向け';
  if (/ブランケット|寝袋|防寒|毛布/.test(name)) return '省スペース向け';
  if (/保育園|子供|こども|幼稚園/.test(name)) return '保育園向け';
  if (/介護|福祉/.test(name)) return '介護施設向け';
  if (/大容量|500回|100回|1000Wh|1500W|業務用|法人|企業/.test(name)) return '大人数向け';
  if (Number(product.price || 0) && Number(product.price || 0) < 5000) return 'コスパ重視';
  return 'まず確認したい候補';
}

function suitedFacility(product, note) {
  if (note.slug === 'hoikuen-bousai') return '園児・職員への使用可否を確認';
  const name = String(rawTitle(product));
  if (/法人|企業|事業所|業務用/.test(name)) return '事業所・施設';
  if (/保育園|子供|園児|幼稚園/.test(name)) return '保育園・学校';
  if (/介護|高齢者/.test(name)) return '介護施設';
  if (/トイレ|断水/.test(name)) return '店舗・オフィス';
  return note.audience;
}

function nurseryCandidateLinks(products) {
  const groups = nurseryGroups(products);
  if (!groups.length) return '';
  return `<nav class="chip-row" aria-label="備蓄品の用途"><span>用途別に見る</span>${groups.map(group => `<a class="chip" href="#nursery-purpose-${group.key}">${esc(group.label)}（${group.products.length}件）</a>`).join('')}</nav>`;
}

function nurseryFoodKindLabel(product) {
  const kind = nurseryFoodKind(product);
  return kind ? `<p class="notice" data-nursery-food-kind>食品の種類（商品名表記）: ${esc(kind)}</p>` : '';
}

function nurseryStockList(products) {
  const purposes = new Set(nurseryGroups(products).map(group => group.key));
  const foodTarget = purposes.has('food') ? '#nursery-purpose-food' : '#quantity';
  const waterTarget = purposes.has('water') ? '#nursery-purpose-water' : `${siteUrl}/pages/water-food-stock.html#comparison`;
  const rows = [
    ['園児の食料・ミルク', '食事形態ごとの人数と、提供する回数を分けて数えます。', '普段のミルク・離乳食・幼児食・個別食、原材料、水・加熱の要否を確認。1袋は園児1人の1食分とは限りません。', foodTarget, '非常食の内容を比較'],
    ['飲用・調理用の水', '飲む量と、調理・調乳などに使う量を分けて確認します。', '容器の容量・重さ・保管場所を確認。乳幼児の飲水量に成人向けの計算値をそのまま使わないでください。', waterTarget, '保存水の容量を比較'],
    ['おむつ・トイレ用品', '使用する園児数、交換頻度、待機時間から不足数を確認します。', 'サイズ、おしり拭き、汚物袋、使用後の保管場所を確認。職員のトイレ用品も別に数えます。', `${siteUrl}/pages/bcp-stockpile-checklist.html`, '備蓄点検リストで確認'],
    ['食器・衛生用品', '食事の提供回数と、配膳・片付けの手順に合わせて数えます。', '紙皿・コップ・スプーン・手袋・袋類など。断水時にも準備と片付けができるか確認します。', `${siteUrl}/topics/water-outage.html`, '断水時に必要なものを確認'],
    ['灯り・防寒・持出し用品', '待機する部屋と避難先、持ち出す担当者を確認します。', 'ライトの電池・充電、毛布や着替え、持出し袋の重さを点検。必要品は園の避難計画に合わせます。', `${siteUrl}/topics/power-outage.html`, '停電時に必要なものを確認'],
    ['職員用の水・食料', '園児分とは分け、待機する職員数と日数から確認します。', '成人向けの目安から使える在庫を引き、保存水・非常食・簡易トイレの購入個数を確認します。', `${siteUrl}/pages/office-stockpile-quantity.html#quantity`, '職員用の購入個数を計算']
  ];
  return `<section class="section" id="nursery-stock-list" aria-labelledby="nursery-stock-heading">
    <h2 id="nursery-stock-heading">保育園の防災備蓄リスト</h2>
    <p>点検の出発点として、6つの区分で整理します。園児の月齢・食事形態、引き渡しまでの待機時間、園の災害計画に合わせて追加・調整してください。</p>
    <style>
      #nursery-stock-list .nursery-stock-items{list-style:none;margin:24px 0;padding:0}
      #nursery-stock-list .nursery-stock-row{border:0;border-top:1px solid var(--rule-2);border-radius:0;background:transparent;margin:0;padding:0}
      #nursery-stock-list summary{min-height:64px;padding:14px 0;cursor:pointer;overflow-wrap:anywhere}
      #nursery-stock-list summary strong{font-size:18px}
      #nursery-stock-list summary span{display:block;margin:6px 0 0 18px;font-size:16px;font-weight:400;line-height:1.7}
      #nursery-stock-list .nursery-stock-check{padding:0 0 18px 18px;min-width:0}
      #nursery-stock-list .nursery-stock-check p{margin:0 0 12px;font-size:16px}
      #nursery-stock-list .small-button{min-height:44px;font-size:16px}
    </style>
    <ul class="nursery-stock-items">${rows.map(([name,quantity,check,href,label],index) => `<li><details class="nursery-stock-row"${index===0 ? ' open' : ''}><summary><strong>${esc(name)}</strong><span>${esc(quantity)}</span></summary><div class="nursery-stock-check"><p><strong>購入前に確認:</strong> ${esc(check)}</p><a class="small-button" href="${esc(href)}">${esc(label)}</a></div></details></li>`).join('')}</ul>
    <p>食品や物品の整理は、<a href="https://www.pref.osaka.lg.jp/documents/22910/guid.pdf" target="_blank" rel="noopener">大阪府泉佐野保健所の保育施設向け資料（2018年）</a>も参考になります。一律の必要日数・数量を定めるものではないため、自治体の案内と園の計画を確認してください。</p>
    <a class="small-button" href="#comparison">非常食の候補を比較する</a>
  </section>`;
}

function cautionForProduct(product, note = {}) {
  if (note.slug === 'hoikuen-bousai') {
    if (isSupplementalCandy(product)) return 'あめはのどに詰まるおそれ。園児用は年齢・食べ方を確認し、食事の食数には含めない';
    if (product.productType === 'food') return '対象年齢・原材料・食べ方・調理用の水を確認';
    if (product.productType === 'disaster-set') return '園児用と職員用で内容・重さ・配布人数を確認';
    if (product.productType === 'water') return '飲用・調乳の用途に合う水か、製品とミルクの表示を確認';
  }
  if (hasAmbiguousToiletQuantity(product)) return '回数と価格は選択肢により変動';
  const facts = productDecisionFacts(product);
  const name = String(rawTitle(product));
  if (!Number(product.reviewCount || 0)) return 'レビューが少ないため仕様確認';
  if (/送料別途|外直送|見積り/.test(name)) return '送料・納期を確認';
  if (facts.toiletSupplyType === 'coagulant-only') return '処理袋・防臭袋が別途必要';
  if (facts.toiletSupplyType === 'bag-only') return '凝固剤が別途必要';
  if (/トイレ|凝固/.test(name)) return '凝固剤・処理袋・防臭袋の数を確認';
  if (/電源|Wh|バッテリー/.test(name)) return '出力W数と充電管理を確認';
  if (/食|パン|ご飯|保存食/.test(name)) return 'アレルギーと期限を確認';
  return '購入前に最新条件を確認';
}

function recommendationBasis(product) {
  const basis = [];
  if (Number(product.price || 0)) basis.push('価格');
  if (Number(product.reviewAverage || 0)) basis.push('レビュー点数');
  if (Number(product.reviewCount || 0) >= 5) basis.push('レビュー件数');
  if (storageYears(product) !== '要確認') basis.push('保存年数');
  if (extractSpec(product) !== '商品ページで確認') basis.push('容量または回数');
  if (Number(product.relevance || 0) > 60) basis.push('事業所用途との一致度');
  if (product.summary && product.summary.length >= 30) basis.push('商品説明の明確さ');
  return basis.length ? basis.slice(0, 4).join('・') : '要確認';
}

function targetPeople(product, note = {}) {
  if (note.slug === 'hoikuen-bousai' && product.productType === 'food') return isSupplementalCandy(product) ? '食事用の食数には含めない' : '園児の食数は年齢・食べ方別に確認';
  if (hasAmbiguousToiletQuantity(product)) return '販売ページで回数を選択';
  const facts = productDecisionFacts(product);
  const name = String(rawTitle(product));
  const toilet = facts.toiletUses;
  if (toilet) return `約${Math.max(1, Math.floor(toilet / 5))}人1日分の目安`;
  if (facts.peopleCapacity) return `${facts.peopleCapacity}人用表記`;
  const meals = name.match(/(\d{1,4})食/);
  if (meals) return `約${Math.max(1, Math.floor(Number(meals[1]) / 3))}人1日分の目安`;
  return '人数入力で確認';
}

function effectiveProducts(page, note, minCount = 8) {
  const eligibleOwn = (page.products || []).filter((product) => matchesPageType(product, { slug: page.slug }));
  const own = [
    ...eligibleOwn.filter((product) => candidateTier(product, { slug: page.slug }) === 'preferred'),
    ...eligibleOwn.filter((product) => candidateTier(product, { slug: page.slug }) === 'supplementary'),
    ...eligibleOwn.filter((product) => candidateTier(product, { slug: page.slug }) === 'demoted')
  ].map((product) => ({ ...product, relatedCandidate: false }));
  if (own.length >= minCount) return prioritizeProductVariety(own);

  const seen = new Set(own.map((product) => product.itemCode || product.url || rawTitle(product)));
  const related = [];
  for (const slug of note.related || []) {
    const relatedPage = pageBySlug(slug);
    const eligibleRelated = (relatedPage?.products || [])
      .filter((product) => matchesPageType(product, { slug: page.slug }))
      .filter((product) => candidateTier(product, { slug: page.slug }) !== 'exclude')
      .sort((a, b) => {
        const order = { preferred: 0, supplementary: 1, demoted: 2 };
        return order[candidateTier(a, { slug: page.slug })] - order[candidateTier(b, { slug: page.slug })];
      });
    for (const product of eligibleRelated) {
      const key = product.itemCode || product.url || rawTitle(product);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      related.push({ ...product, relatedCandidate: true, relatedFrom: relatedPage.title });
      if (own.length + related.length >= minCount) break;
    }
    if (own.length + related.length >= minCount) break;
  }
  return prioritizeProductVariety([...own, ...related]);
}

function powerLoadTool() {
  return `<details data-power-load-tool>
    <summary>機器のW数と台数から、合計消費電力を出す</summary>
    <p id="powerLoadNotice">同時に使う機器の消費電力を、機器の表示・説明書で確認して入力してください。起動時電力は別に確認が必要です。未使用の行は空欄のままにしてください。</p>
    ${[1, 2, 3].map(index => `<div class="calc-grid power-load-row">
      <label>機器${index}の消費電力（W）<input class="calc-input" data-load-watts type="number" min="1" max="100000" step="1" inputmode="numeric" aria-describedby="powerLoadNotice"></label>
      <label>機器${index}の台数<input class="calc-input" data-load-count type="number" min="1" max="1000" step="1" inputmode="numeric" value="1" aria-describedby="powerLoadNotice"></label>
    </div>`).join('')}
    <p id="powerLoadTotal" role="status">消費電力と台数を入力してください。</p>
    <button class="button secondary" type="button" id="powerLoadApply" disabled>合計Wを容量計算に反映</button>
    <p class="notice">消費電力は整数で1～100,000W、台数は1～1,000台、合計は100,000Wまでの計算補助です。<a href="https://community.jackery.jp/knowledge/portable-power-stations1/how-to-choose" target="_blank" rel="noopener">消費電力・定格出力の確認方法（Jackery）</a></p>
    <noscript><p>各機器のW数に台数を掛けて足し合わせ、合計消費電力の欄へ入力してください。</p></noscript>
  </details>
  <style>[data-power-load-tool]{margin:16px 0;padding:12px 0;border-top:1px solid var(--rule);border-bottom:1px solid var(--rule)}[data-power-load-tool] summary{cursor:pointer;min-height:44px;font-size:16px;font-weight:700;line-height:1.6;padding:8px 0}[data-power-load-tool] .power-load-row{grid-template-columns:minmax(0,2fr) minmax(0,1fr);padding:8px 0}[data-power-load-tool] label{font-size:16px}[data-power-load-tool] button.button{display:flex;align-items:center;justify-content:center;width:340px;min-height:48px;max-width:100%;padding:12px;font-family:inherit;font-size:16px;line-height:1.5;white-space:normal;text-decoration:none;border:1px solid var(--main);background:#fff;color:var(--main)}[data-power-load-tool] button::after{content:none}[data-power-load-tool] button:disabled{opacity:.55;cursor:not-allowed}</style>
  <script>(function(){
    var totalPowerWatts=${totalPowerWatts.toString()};
    var tool=document.querySelector('[data-power-load-tool]');
    var output=document.getElementById('powerLoadTotal');
    var apply=document.getElementById('powerLoadApply');
    function readLoads(){
      return Array.from(tool.querySelectorAll('.power-load-row')).map(function(row){
        return {watts:row.querySelector('[data-load-watts]').value,count:row.querySelector('[data-load-count]').value};
      });
    }
    function update(){
      var total=totalPowerWatts(readLoads());
      apply.disabled=total===null;
      output.textContent=total===null ? '消費電力と台数を確認してください。合計は100,000Wまでです。' : '入力した機器の合計: '+total.toLocaleString('ja-JP')+'W';
    }
    tool.addEventListener('input',update);
    apply.addEventListener('click',function(){
      var total=totalPowerWatts(readLoads());
      if(total===null) return;
      var input=document.getElementById('powerWatts');
      input.value=String(total);
      input.dispatchEvent(new Event('input',{bubbles:true}));
      input.dispatchEvent(new Event('change',{bubbles:true}));
      output.textContent='合計'+total.toLocaleString('ja-JP')+'Wを容量計算に反映しました。';
    });
  })();</script>`;
}

function powerEstimateSection() {
  return `<section class="section card calc-card" id="quantity">
    <div class="section-title"><div><p class="eyebrow">必要容量の目安</p><h2>何を何時間動かすかで、必要Whを確認</h2></div><p class="notice">医療・介護機器はメーカーや専門業者にも確認してください。</p></div>
    ${powerLoadTool()}
    <div class="calc-grid">
      <label>同時に使う機器の合計<input class="calc-input" id="powerWatts" type="number" min="1" max="100000" value="300" required><small>機器の表示で確認した消費電力（W）</small></label>
      <label>動かしたい時間<input class="calc-input" id="powerHours" type="number" min="0.5" max="168" step="0.5" value="4" required><small>使用時間（時間）</small></label>
      <label>見積もりの余裕分<input class="calc-input" id="powerMargin" type="number" min="0" max="100" value="20" required><small>必要電力量への上乗せ率（%）</small></label>
    </div>
    <div class="estimate-grid power-estimate" aria-live="polite"><div><span>容量の計算目安</span><strong id="powerEstimate">1,500Wh以上</strong><small>W × 時間 ＋ 余裕分。定格出力Wも別に確認</small></div></div>
    <p class="notice">計算例は300W × 4時間 × 1.2を100Wh単位で切り上げた値です。実際の使用時間は変換効率、温度、機器の動作で変わります。起動時電力・波形・切替時間は別途確認してください。医療・生命維持機器の適合判定には使えません。</p>
    <div class="hero-actions"><a class="button orange" href="#power-candidates">計算条件に合う候補を見る</a><a class="button secondary" href="#comparison">全候補の容量・出力を比較</a></div>
  </section>`;
}

function restaurantWaterOutageSection() {
  return `<section class="section card" id="quantity">
    <div class="section-title"><div><p class="eyebrow">断水時の判断順</p><h2>商品を選ぶ前に、営業可否と用途を分ける</h2></div><p class="notice">自治体・保健所・施設の衛生管理手順を優先してください。</p></div>
    <div class="decision-strip flow"><div><strong>1. 営業可否</strong><span>調理・洗浄・トイレの条件を確認</span></div><div><strong>2. 飲料・調理</strong><span>飲用可能な水と給水容器を分ける</span></div><div><strong>3. 手指衛生・トイレ</strong><span>流水が必要な作業と代替用品を分ける</span></div><div><strong>4. 清掃・復旧</strong><span>濁り、異臭、機器、配管を確認</span></div></div>
    <div class="hero-actions"><a class="button orange" href="#comparison">用途別の商品候補を見る</a></div>
  </section>`;
}

function nurseryMealEstimate() {
  return `<div data-nursery-meal-plan>
    <h3>園児用の食事は、食事形態ごとに数える</h3>
    <div class="calc-grid">
      <label>同じ食事形態の園児数（人）<input class="calc-input" id="nursery-children" type="number" min="0" max="3000" step="1" placeholder="例: 30" aria-describedby="nursery-meal-note"></label>
      <label>1人に提供する回数（回）<input class="calc-input" id="nursery-servings" type="number" min="1" max="100" step="1" placeholder="例: 2" aria-describedby="nursery-meal-note"></label>
    </div>
    <p aria-live="polite" aria-atomic="true">食事の提供予定数: <strong id="nursery-meal-total">未入力</strong></p>
    <p id="nursery-meal-note">提供予定数を確認するための目安です。1袋が園児1人の1食分とは限りません。ミルク・離乳食・幼児食・個別食は別に数え、対象年齢、内容量、原材料と調理方法を確認してください。</p>
    <p><a id="nursery-meal-comparison" href="#comparison">対象年齢・内容量を確認して食事の候補を比較</a></p>
    <script data-nursery-meal-script>
      (function(){
        var children=document.getElementById('nursery-children');
        var servings=document.getElementById('nursery-servings');
        var result=document.getElementById('nursery-meal-total');
        function value(input){
          if(input.value.trim()==='') return null;
          var number=Number(input.value);
          return Number.isInteger(number)&&number>=Number(input.min)&&number<=Number(input.max)?number:NaN;
        }
        function update(){
          var people=value(children),times=value(servings);
          children.setAttribute('aria-invalid',String(Number.isNaN(people)));
          servings.setAttribute('aria-invalid',String(Number.isNaN(times)));
          if(Number.isNaN(people)||Number.isNaN(times)){
            result.textContent='人数・提供回数の値を確認';
            result.dataset.state='invalid';
          }else if(people===null||times===null){
            result.textContent='未入力';
            result.dataset.state='empty';
          }else{
            result.textContent=(people*times).toLocaleString('ja-JP')+'食（提供予定）';
            result.dataset.state='valid';
          }
        }
        children.addEventListener('input',update);
        servings.addEventListener('input',update);
        update();
      })();
    </script>
  </div>`;
}

function quantityEstimateSection(slug = '') {
  if (slug === 'portable-power-kaigo') return powerEstimateSection();
  if (slug === 'restaurant-dansui') return restaurantWaterOutageSection();
  const defaultDays = slug ? 3 : 1;
  const initialPeople = 10;
  const initialWater = initialPeople * defaultDays * 3;
  const initialFood = initialPeople * defaultDays * 3;
  const initialToilet = initialPeople * defaultDays * 5;
  return `<section class="section card calc-card" id="quantity">
    ${slug === 'hoikuen-bousai' ? `<h2>園児用と職員用を分けて、必要な食数を数える</h2>
    <p>園児用は「食事形態ごとの人数 × 提供する食事の回数」を出発点にします。例として、同じ食事を提供する園児30人に2回配るなら60食です。ミルク・離乳食・個別食と職員分は別に数えます。袋数をそのまま食数に置き換えず、内容量と配布方法を確認してください。</p>
    <ul class="checklist"><li>授乳・離乳食・幼児食それぞれの人数と提供回数</li><li>個別対応が必要な食品と、職員用の食料</li><li>飲用・調理用の水、使い捨て食器、おむつなどの不足数</li><li>保管場所、到着時の賞味期限、入れ替え時期</li></ul>
    ${nurseryMealEstimate()}
    <p class="notice">数量は園の計画に合わせるための目安です。成人向けの水・食料の計算を、乳幼児の飲食量としてそのまま使わないでください。</p>
    <p><a href="https://www.maff.go.jp/j/zyukyu/foodstock/guidebook.html">農林水産省の食品ストックガイドを見る</a>。家庭向けの資料であり、園の備蓄基準を定めるものではありません。</p>
<h3>職員・成人の来訪者用の備蓄目安</h3><p>下の入力欄には成人のみを入れてください。園児分は上の手順で別に数えます。</p>` : ''}
    <div class="section-title"><div><p class="eyebrow">必要数量の目安</p><h2>人数と日数から、まず必要量をざっくり確認</h2></div><p class="notice">目安です。施設条件に合わせて調整してください。</p></div>
    <div class="calc-grid">
      <label>従業員・職員数<input class="calc-input" id="staffCount" type="number" min="0" value="10"></label>
      <label>待機日数<input class="calc-input" id="daysCount" type="number" min="1" value="${defaultDays}"></label>
      <label>${slug === 'hoikuen-bousai' ? '成人の来訪者数（園児を除く）' : '来客・利用者数'}<input class="calc-input" id="visitorCount" type="number" min="0" value="0"></label>
    </div>
    <div class="estimate-grid" aria-live="polite">
      <div><span>水</span><strong id="waterEstimate">${initialWater}L</strong><small>1人1日3Lの目安</small>${slug === 'office-stockpile-quantity' ? '<a class="order-jump" hidden data-order-jump="water" href="#example-water"></a><a class="estimate-action" data-procurement-kind="water" href="#procurement-water" aria-label="保存水の在庫を入力">在庫を入力</a>' : ''}</div>
      <div><span>食料</span><strong id="foodEstimate">${initialFood}食</strong><small>1人1日3食の目安</small>${slug === 'office-stockpile-quantity' ? '<a class="order-jump" hidden data-order-jump="food" href="#example-food"></a><a class="estimate-action" data-procurement-kind="food" href="#procurement-food" aria-label="非常食の在庫を入力">在庫を入力</a>' : ''}</div>
      <div><span>簡易トイレ</span><strong id="toiletEstimate">${initialToilet}回分</strong><small>1人1日5回の目安</small>${slug === 'office-stockpile-quantity' ? '<a class="estimate-action" data-procurement-kind="toilet" href="#procurement-toilet" aria-label="簡易トイレの購入個数と予算を確認">購入個数を確認</a>' : ''}</div>
      <div><span>保温シート・毛布</span><strong id="blanketEstimate">10枚</strong><small>1人1枚の目安</small>${slug === 'office-stockpile-quantity' ? '<a class="estimate-action" data-procurement-kind="blankets" href="#procurement-blankets" aria-label="毛布・保温シートの購入個数と予算を確認">購入個数を確認</a>' : ''}</div>
    </div>
    ${slug === 'toilet-office' ? `<div class="compare-scroll quantity-guide"><table class="compare-table"><thead><tr><th>利用人数</th><th>3日分</th><th>7日分</th></tr></thead><tbody><tr><td>10人</td><td>150回</td><td>350回</td></tr><tr><td>30人</td><td>450回</td><td>1,050回</td></tr><tr><td>50人</td><td>750回</td><td>1,750回</td></tr></tbody></table></div>` : ''}${slug === 'office-stockpile-quantity' ? `<p>必要量がそのまま購入量とは限りません。期限内で使える在庫を引いて、買い足す量を確認してください。</p><p><a class="button orange" data-procurement-entry href="#procurement">在庫・購入個数を確認</a></p>` : ''}
    <div class="stock-plan-actions" aria-labelledby="stock-plan-title">
      <div><p class="eyebrow">この条件で比較</p><h3 id="stock-plan-title">必要量を持ったまま、商品候補を見る</h3></div>
      <div class="stock-plan-grid">
        <a class="stock-plan-link" data-stock-plan="toilet" data-plan-path="${siteUrl}/pages/toilet-office.html" href="${siteUrl}/pages/toilet-office.html?staff=${initialPeople}&amp;days=${defaultDays}&amp;visitors=0#comparison"><span>簡易トイレ</span><strong id="toiletPlanLabel">${initialToilet}回分を比較</strong><small>回数・保存年数・袋の構成を見る</small></a>
        <a class="stock-plan-link" data-stock-plan="water_food" data-plan-path="${siteUrl}/pages/water-food-stock.html" href="${siteUrl}/pages/water-food-stock.html?staff=${initialPeople}&amp;days=${defaultDays}&amp;visitors=0#comparison"><span>保存水・非常食</span><strong id="waterFoodPlanLabel">${initialPeople}人・${defaultDays}日分を比較</strong><small>水量・食数・保存年数を見る</small></a>
        <a class="stock-plan-link" data-stock-plan="food" data-plan-path="${siteUrl}/pages/emergency-food-office.html" href="${siteUrl}/pages/emergency-food-office.html?staff=${initialPeople}&amp;days=${defaultDays}&amp;visitors=0#comparison"><span>会社向け非常食セット</span><strong id="foodPlanLabel">${initialFood}食分の候補を比較</strong><small>食数・調理に必要な水・アレルギー表示を確認</small></a>
        <a class="stock-plan-link" data-stock-plan="office_stock" data-plan-path="${siteUrl}/pages/office-bichiku.html" href="${siteUrl}/pages/office-bichiku.html#comparison"><span>まとめて確認</span><strong id="officePlanLabel">10人分の備蓄を見る</strong><small>セットだけで不足しないか確認</small></a>
      </div>
    </div>
    ${paidProductEnabled ? `<div class="calc-kit-next"><div><p class="eyebrow">現在庫まで整理する</p><h3>必要量と在庫の差を、購入箱数・概算予算までまとめる</h3><p>この計算結果を出発点に、保有数、保存期限、候補商品の単価をExcelで確認できます。</p></div><a class="button orange" href="${siteUrl}/pages/${paidProduct.slug}.html" data-paid-kit-offer="true" data-plan-path="${siteUrl}/pages/${paidProduct.slug}.html">備蓄算定キットの実画面を見る</a></div>` : ''}
  </section>`;
}

function disasterChips(items, active = '') {
  return items.map((item) => `<a class="chip ${item === active ? 'active' : ''}" href="${siteUrl}/#${encodeURIComponent(item)}">${esc(item)}</a>`).join('');
}

function layout(title, body, description, canonical, options = {}) {
  const hasAmazonLinks = body.includes('data-affiliate-merchant="amazon"');
  const crumbs = options.crumbs || [];
  const socialImage = options.ogImage ? `<meta property="og:image" content="${esc(options.ogImage)}"><meta name="twitter:image" content="${esc(options.ogImage)}">` : '';
  const breadcrumb = crumbs.length ? `<nav class="breadcrumb" aria-label="パンくず"><a href="${siteUrl}/">ホーム</a>${crumbs.map((item) => `<span>/</span><span>${esc(item)}</span>`).join('')}</nav>` : '';
  const affiliateDisclosure = options.hideAffiliateDisclosure ? '' : `<p class="affiliate-disclosure">このサイトにはアフィリエイト広告を含みます。${hasAmazonLinks ? ` ${amazonDisclosure}` : ''}</p>`;
  const sharing = options.hideShare ? '' : shareSection(title, canonical);
  const robots = options.robots ? `<meta name="robots" content="${esc(options.robots)}">` : '';
  return `<!doctype html>
<html lang="ja">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${esc(title)} | 事業所防災ナビ</title>
  <meta name="description" content="${esc(description)}">
  ${robots}
  <link rel="canonical" href="${esc(canonical)}">
  <meta property="og:type" content="website">
  <meta property="og:site_name" content="事業所防災ナビ">
  <meta property="og:locale" content="ja_JP">
  <meta property="og:title" content="${esc(title)} | 事業所防災ナビ">
  <meta property="og:description" content="${esc(description)}">
  <meta property="og:url" content="${esc(canonical)}">
${socialImage}
  <meta name="twitter:card" content="${socialImage ? 'summary_large_image' : 'summary'}">
  <meta name="twitter:title" content="${esc(title)} | 事業所防災ナビ">
  <meta name="twitter:description" content="${esc(description)}">
  <meta name="theme-color" content="#0e3d49">
  <link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect width='64' height='64' rx='8' fill='%230e3d49'/%3E%3Ctext x='32' y='44' text-anchor='middle' font-size='36' fill='white'%3E%E5%82%99%3C/text%3E%3C/svg%3E">
  ${analyticsHead()}
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Shippori+Mincho+B1:wght@600;700;800&family=Zen+Kaku+Gothic+New:wght@400;500;700;900&display=swap">
  <style>
    /* Hallmark · genre: procurement field guide · tone: calm, exacting, trustworthy · anchor: deep teal ink on kinari paper with persimmon accent · type: Shippori Mincho B1 display over Zen Kaku Gothic New text · structure: editorial catalogue ruled by warm hairlines */
    :root{color-scheme:light;
      --paper:#f4efe3;--paper-2:#ece4d0;--card:#fdfbf4;
      --ink:#222d30;--ink-2:#39494d;--muted:#5b6763;
      --main:#0e3d49;--main-2:#0f5a50;
      --accent:#d4711c;--accent-deep:#9d4d06;--accent-soft:#f8e7cf;
      --rule:#d9d0ba;--rule-2:#c3b795;--teal-soft:#e3ebe2;
      --shadow:0 12px 30px rgba(34,45,48,.07);
      --font-body:"Zen Kaku Gothic New","Yu Gothic","Hiragino Kaku Gothic ProN","Meiryo",sans-serif;
      --font-display:"Shippori Mincho B1","Yu Mincho","Hiragino Mincho ProN",serif}
    *{box-sizing:border-box}
    html{scroll-behavior:smooth;overflow-x:clip}
    body{margin:0;background:var(--paper);color:var(--ink);font-family:var(--font-body);font-size:16px;line-height:1.8;overflow-x:clip}
    body::before{content:"";position:fixed;top:0;left:0;right:0;height:5px;z-index:60;background:linear-gradient(90deg,var(--main) 0 62%,var(--main-2) 62% 82%,var(--accent) 82% 100%)}
    body::after{content:"";position:fixed;inset:0;z-index:1;pointer-events:none;opacity:.5;background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='140' height='140'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.9' numOctaves='2' stitchTiles='stitch'/%3E%3CfeColorMatrix type='saturate' values='0'/%3E%3CfeComponentTransfer%3E%3CfeFuncA type='linear' slope='0.045'/%3E%3C/feComponentTransfer%3E%3C/filter%3E%3Crect width='140' height='140' filter='url(%23n)'/%3E%3C/svg%3E")}
    main{position:relative;z-index:2;max-width:1240px;margin:0 auto;padding:26px 20px 64px}
    ::selection{background:var(--main);color:#fdfbf4}
    a{color:var(--main-2)}
    :focus-visible{outline:3px solid var(--accent);outline-offset:2px}
    img{max-width:100%}
    h1,h2,h3{overflow-wrap:anywhere;min-width:0}
    h1{font-family:var(--font-display);font-weight:800;font-feature-settings:"palt";letter-spacing:.01em;font-size:clamp(34px,5vw,58px);line-height:1.22;margin:0 0 16px}
    h2{font-family:var(--font-display);font-weight:700;font-feature-settings:"palt";letter-spacing:.01em;font-size:clamp(22px,2.4vw,27px);line-height:1.42;margin:0 0 12px;color:var(--ink)}
    h3{font-size:17.5px;font-weight:900;line-height:1.5;margin:0 0 8px}
    .section>h2::before,.section-title h2::before{content:"";display:inline-block;width:11px;height:11px;background:var(--accent);margin-right:12px;transform:translateY(-2px) rotate(45deg)}
    .lead{font-size:17.5px;max-width:860px;color:var(--ink-2)}
    .muted,.notice{color:var(--muted)}
    .notice{font-size:13px}
    .eyebrow{font-size:12.5px;font-weight:900;letter-spacing:.14em;color:var(--accent-deep);margin:0 0 8px}
    .section{margin-top:34px}
    .section-title{display:flex;justify-content:space-between;gap:14px;align-items:end;margin-bottom:14px}
    #quantity,#disasters,#popular,#categories,#comparison,#related,#conclusion,#products,#faq{scroll-margin-top:24px}

    /* header / footer */
    .site-head{display:flex;justify-content:space-between;gap:18px;align-items:center;padding:14px 0 13px;border-bottom:1px solid var(--rule);margin-bottom:0}
    .brand{display:flex;align-items:center;gap:10px;font-family:var(--font-display);font-weight:800;font-size:21px;letter-spacing:.06em;text-decoration:none;color:var(--main)}
    .brand::before{content:"備";display:grid;place-items:center;width:32px;height:32px;flex:none;background:var(--main);color:#f6f1e2;font-size:17px;font-weight:700;border-radius:4px;box-shadow:2px 2px 0 var(--accent)}
    .nav{display:flex;gap:16px;flex-wrap:wrap}
    .nav a{font-size:14px;font-weight:700;text-decoration:none;color:var(--ink-2);padding:5px 0}
    .nav a:hover{color:var(--main);text-decoration:underline;text-decoration-color:var(--accent);text-decoration-thickness:2px;text-underline-offset:6px}
    .breadcrumb{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:12px 0 2px;color:var(--muted);font-size:12.5px}
    .breadcrumb a{text-decoration:none;color:var(--muted)}
    .breadcrumb a:hover{color:var(--main)}
    .site-footer{border-top:1px solid var(--rule);margin-top:52px;padding:18px 0 0;color:var(--muted);font-size:12px;display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap}
    .site-footer a{color:var(--muted);text-decoration:none}
    .site-footer nav{display:flex;gap:14px;flex-wrap:wrap}
    .affiliate-disclosure{margin:10px 0 0;color:var(--muted);font-size:12px}

    /* primitives */
    ${hasAmazonLinks ? '.amazon-link{font-size:16px}\n    ' : ''}.button{display:inline-flex;align-items:center;justify-content:center;gap:.5em;min-height:48px;padding:12px 20px;background:var(--main);color:#fdfbf4;border-radius:4px;text-decoration:none;font-weight:700;letter-spacing:.03em;box-shadow:inset 0 -2px 0 rgba(0,0,0,.22);transition:transform .18s ease,filter .18s ease}
    .button::after{content:"→";font-weight:400;transition:transform .18s ease}
    .button:hover{transform:translateY(-1px);filter:brightness(1.06)}
    .button:hover::after{transform:translateX(3px)}
    .button.orange{background:var(--accent)}
    .button.secondary{background:transparent;color:var(--main-2);box-shadow:none;padding-inline:6px;text-decoration:underline;text-decoration-thickness:1.5px;text-underline-offset:5px}
    .button.secondary:hover{color:var(--accent-deep)}
    a.button[target="_blank"]::after{content:"↗"}
    .small-button{display:inline-flex;align-items:center;gap:.4em;min-height:36px;padding:7px 12px;border-radius:3px;background:var(--main-2);color:#fdfbf4;text-decoration:none;font-weight:700;font-size:13.5px;white-space:nowrap;box-shadow:inset 0 -2px 0 rgba(0,0,0,.2);transition:transform .18s ease,filter .18s ease}
    .small-button:hover{transform:translateY(-1px);filter:brightness(1.08)}
    .chip-row{display:flex;gap:9px;flex-wrap:wrap}
    .chip,.pill{display:inline-flex;align-items:center;gap:6px;padding:6px 12px;font-size:13px;font-weight:700;text-decoration:none}
    .chip{background:var(--card);color:var(--main);border:1px solid var(--rule-2);border-radius:999px;transition:border-color .18s ease,background .18s ease}
    .chip:hover{border-color:var(--accent);background:#fff}
    .chip.active{background:var(--accent-soft);border:1px solid #e2b071;color:var(--accent-deep)}
    .pill{font-size:12.5px;border-radius:3px;padding:4px 10px;background:var(--teal-soft);color:var(--main);border:1px solid #c8d6c9}
    .pill.orange{background:var(--accent-soft);border-color:#e8bc80;color:var(--accent-deep)}
    .pill.navy{background:var(--teal-soft);color:var(--main)}
    .card{background:var(--card);border:1px solid var(--rule);border-radius:6px;padding:24px;box-shadow:var(--shadow)}
    .card h2 a,.card h3 a{text-decoration:none;color:var(--ink)}
    .card h2 a:hover,.card h3 a:hover{text-decoration:underline;text-decoration-color:var(--accent);text-decoration-thickness:2px;text-underline-offset:4px}
    .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(250px,1fr));gap:16px}
    .two{display:grid;grid-template-columns:1.1fr .9fr;gap:16px}
    .search-box{display:grid;grid-template-columns:1fr auto;gap:8px}
    .search-box input{min-height:48px;border:1px solid var(--rule-2);border-radius:4px;padding:0 14px 0 42px;font-size:16px;font-family:var(--font-body);background:#fff url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='18' height='18' viewBox='0 0 24 24' fill='none' stroke='%230e3d49' stroke-width='2.4' stroke-linecap='round'%3E%3Ccircle cx='11' cy='11' r='7'/%3E%3Cpath d='m20 20-3.8-3.8'/%3E%3C/svg%3E") 14px 50% no-repeat}
    .search-box input:focus{outline:none;border-color:var(--accent);box-shadow:0 0 0 3px rgba(212,113,28,.18)}

    /* home hero */
    .home-hero{display:grid;grid-template-columns:minmax(0,1.02fr) minmax(360px,.78fr);align-items:stretch;border-bottom:1px solid var(--rule)}
    .hero-main{padding:56px 46px 46px 2px}
    .hero-main .hero-kicker{display:inline-flex;align-items:center;gap:10px;margin:0 0 18px;padding:0 0 6px;border-bottom:3px solid var(--accent);font-size:13.5px;font-weight:900;letter-spacing:.16em;color:var(--main)}
    .hero-main h1{font-size:clamp(38px,5.2vw,62px);line-height:1.18;max-width:800px;margin-bottom:18px;word-break:keep-all}
    .hero-main h1 span{color:var(--main);background:linear-gradient(transparent 70%,rgba(212,113,28,.26) 70%)}
    .hero-main .hero-sub{font-size:clamp(17px,1.7vw,21px);line-height:1.85;font-weight:500;color:var(--ink-2);max-width:700px;margin:0 0 14px}
    .hero-actions{display:flex;gap:12px;flex-wrap:wrap;align-items:center;margin-top:22px}
    .hero-subroutes{display:flex;flex-wrap:wrap;gap:10px 18px;margin-top:15px}
    .hero-subroutes a{color:var(--main);font-size:14px;font-weight:800;text-underline-offset:4px}
    .search-compact{max-width:700px;margin-top:24px}
    .hero-stats{display:flex;gap:26px;flex-wrap:wrap;margin-top:20px;padding-top:14px;border-top:1px solid var(--rule)}
    .hero-stats span{color:var(--muted);font-size:12px}
    .hero-stats strong{font-family:var(--font-display);font-weight:700;color:var(--main);font-size:17px;margin-right:6px}

    /* home hero shelf */
    .hero-shopping{padding:32px 24px 26px;border-left:1px solid var(--rule);background:var(--paper-2)}
    .shopping-head{display:flex;justify-content:space-between;gap:12px;align-items:baseline;border-bottom:1px solid var(--rule-2);padding-bottom:10px;margin-bottom:14px}
    .shopping-head strong{font-family:var(--font-display);font-weight:700;font-size:20px;color:var(--main)}
    .shopping-head span{color:var(--muted);font-size:12px}
    .showcase-grid{display:grid;grid-template-columns:minmax(0,1.18fr) minmax(0,.82fr);grid-template-rows:1fr 1fr;gap:14px 18px}
    .showcase-card{display:grid;grid-template-columns:94px 1fr;gap:12px;align-items:center;padding:0 0 13px;border-bottom:1px solid var(--rule-2);text-decoration:none;color:var(--ink)}
    .showcase-card:first-child{grid-row:span 2;grid-template-columns:1fr;grid-template-rows:250px auto auto;align-items:start;padding:0 18px 0 0;border-bottom:0;border-right:1px solid var(--rule-2)}
    .showcase-card img{width:100%;height:94px;object-fit:contain;background:#fff;border:1px solid var(--rule);transition:transform .25s ease}
    .showcase-card:first-child img{height:250px}
    .showcase-card:hover img{transform:scale(1.03)}
    .showcase-card span{font-size:13.5px;font-weight:700;line-height:1.55}
    .showcase-card:hover span{text-decoration:underline;text-decoration-thickness:1.5px;text-underline-offset:4px}
    .showcase-card em{font-style:normal;font-size:12.5px;font-weight:700;color:var(--accent-deep);text-decoration:underline;text-underline-offset:3px;width:max-content;max-width:100%;white-space:nowrap}
    .showcase-card em::after{content:" →"}
    .shopping-checks{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));margin-top:26px;border-top:1px solid var(--rule-2);border-bottom:1px solid var(--rule-2)}
    .shopping-checks div{padding:12px 12px;border-left:1px solid var(--rule-2)}
    .shopping-checks div:first-child{border-left:0}
    .shopping-checks strong{display:block;color:var(--main);font-size:15px}
    .shopping-checks span{display:block;font-size:12px;color:var(--muted)}

    /* home: numbered decision strip */
    .decision-strip{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));border-bottom:1px solid var(--rule);counter-reset:step}
    .decision-strip div{position:relative;padding:20px 18px 20px 66px;border-left:1px solid var(--rule);counter-increment:step}
    .decision-strip div:first-child{border-left:0;padding-left:52px}
    .decision-strip div::before{content:"0" counter(step);position:absolute;left:18px;top:16px;font-family:var(--font-display);font-weight:700;font-size:26px;color:var(--accent);line-height:1}
    .decision-strip div:first-child::before{left:4px}
    .decision-strip strong{display:block;color:var(--main);font-size:16px}
    .decision-strip span{display:block;color:var(--muted);font-size:13px;margin-top:3px}

    /* home: route board */
    .route-board{display:grid;grid-template-columns:minmax(250px,.72fr) minmax(0,1.28fr);gap:40px;padding-top:6px}
    .route-board .desk-note{padding:0}
    .desk-note h2{font-size:clamp(24px,2.6vw,30px);color:var(--main)}
    .desk-note p{margin:0 0 14px;color:var(--ink-2)}
    .desk-note small{display:block;color:var(--muted);font-size:12.5px}
    .route-tiles{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:0 26px}
    .route-tile{position:relative;display:grid;grid-template-columns:82px 1fr;gap:14px;align-items:center;padding:14px 30px 14px 0;border-bottom:1px solid var(--rule);text-decoration:none;color:var(--ink)}
    .route-tile img{width:82px;height:82px;object-fit:contain;background:#fff;border:1px solid var(--rule);transition:transform .25s ease}
    .route-tile strong{display:block;color:var(--main);font-size:17.5px}
    .route-tile>span span{display:block;color:var(--muted);font-size:13px}
    .route-tile::after{content:"→";position:absolute;right:4px;top:50%;transform:translateY(-50%);color:var(--rule-2);font-size:18px;transition:transform .2s ease,color .2s ease}
    .route-tile:hover::after{transform:translate(4px,-50%);color:var(--accent)}
    .route-tile:hover img{transform:scale(1.04)}
    .route-tile:hover strong{text-decoration:underline;text-decoration-color:var(--accent);text-decoration-thickness:2px;text-underline-offset:4px}

    /* home: proof + starter + strip */
    .split-proof{display:grid;grid-template-columns:minmax(0,.9fr) minmax(0,1.1fr);gap:32px;align-items:start;padding:32px 0;border-top:1px solid var(--rule);border-bottom:1px solid var(--rule)}
    .split-proof h2{font-size:clamp(23px,2.5vw,28px)}
    .split-proof p{font-size:16.5px;color:var(--ink-2);margin:0}
    .proof-list{display:grid;gap:0;margin:0;padding:0;list-style:none}
    .proof-list div{display:grid;grid-template-columns:150px 1fr;gap:16px;border-bottom:1px solid var(--rule);padding:12px 0}
    .proof-list div:last-child{border-bottom:0}
    .proof-list strong{color:var(--main)}
    .proof-list span{color:var(--muted)}
    .starter-grid{display:grid;grid-template-columns:1fr;border-top:1px solid var(--rule)}
    .starter-card{display:grid;grid-template-columns:118px minmax(0,1fr);gap:16px;align-items:center;padding:16px 0;border:0;border-bottom:1px solid var(--rule);border-radius:0;background:transparent;box-shadow:none}
    .starter-card img{width:118px;height:104px;object-fit:contain;background:#fff;border:1px solid var(--rule);padding:7px}
    .starter-card h3{margin-bottom:4px;font-family:var(--font-display);font-weight:700;font-size:19px}
    .starter-card .pill{border:0;border-radius:0;padding:0;background:transparent;color:var(--accent-deep);letter-spacing:.06em;font-size:12px}
    .starter-card .pill::before{content:"";display:inline-block;width:8px;height:8px;background:var(--accent);transform:rotate(45deg)}
    .starter-card .small-button{margin-top:8px}
    .check-strip{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));border-top:1px solid var(--rule);border-bottom:1px solid var(--rule)}
    .check-strip div{padding:16px 17px;border-left:1px solid var(--rule)}
    .check-strip div:first-child{border-left:0}
    .check-strip strong{display:block;color:var(--main);font-family:var(--font-display);font-weight:700;font-size:18px}
    .check-strip span{display:block;color:var(--muted);font-size:13px}

    /* home: popular + categories editorial rows */
    #popular .grid{grid-template-columns:repeat(2,minmax(0,1fr));gap:0 30px;border-top:1px solid var(--rule)}
    #popular .popular-card{padding:16px 0;border:0;border-bottom:1px solid var(--rule);border-radius:0;background:transparent;box-shadow:none}
    #popular .pill{border:0;border-radius:0;padding:0;background:transparent;color:var(--accent-deep);font-size:12px;letter-spacing:.06em}
    #categories .grid{gap:0 26px;border-top:1px solid var(--rule)}
    #categories .category-card{padding:16px 0;border:0;border-bottom:1px solid var(--rule);border-radius:0;background:transparent;box-shadow:none}
    .category-card{display:flex;flex-direction:column;gap:9px}
    .category-card p{margin:0;color:var(--ink-2);font-size:14.5px}
    .category-card .count{margin-top:auto;color:var(--muted);font-size:12.5px}
    .popular-card h3,.category-card h3{font-family:var(--font-display);font-weight:700;font-size:19px}

    /* worksheet calculator */
    .calc-card{border:1px solid var(--rule-2);background:var(--card);background-image:repeating-linear-gradient(0deg,rgba(14,61,73,.045) 0 1px,transparent 1px 26px),repeating-linear-gradient(90deg,rgba(14,61,73,.045) 0 1px,transparent 1px 26px)}
    .calc-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:12px}
    .procurement-row{padding:20px 0;border-top:1px solid var(--rule)}
    .procurement-row h3{margin:0 0 12px}
    .procurement-row .calc-grid label{font-size:16px;letter-spacing:0}
    .procurement-row input{min-width:0;width:100%;box-sizing:border-box}
    .procurement-result{display:flex;flex-wrap:wrap;gap:12px 24px;margin:16px 0}
    .procurement-result strong{color:var(--main)}
    .procurement-total{font-size:20px;font-weight:700;padding-top:16px;border-top:2px solid var(--rule)}
    .calc-grid label{display:grid;gap:6px;font-weight:700;font-size:14px}
    .calc-input{min-height:46px;border:1px solid var(--rule-2);border-radius:4px;padding:0 12px;font-size:17px;font-family:var(--font-body);font-weight:700;color:var(--main);background:#fff}
    .calc-input:focus{outline:none;border-color:var(--accent);box-shadow:0 0 0 3px rgba(212,113,28,.18)}
    .estimate-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin-top:16px}
    .estimate-grid div{background:#fff;border:1px solid var(--rule);border-radius:4px;padding:14px}
    .estimate-grid span,.estimate-grid small{display:block;color:var(--muted)}
    .estimate-grid span{font-size:12.5px;font-weight:700;letter-spacing:.08em}
    .estimate-grid strong{display:block;font-family:var(--font-display);font-weight:700;font-size:30px;line-height:1.3;color:var(--main)}
    .estimate-grid small{font-size:11.5px}
    .calc-kit-next{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:22px;align-items:center;margin-top:18px;padding:18px 0 0;border-top:1px solid var(--rule-2)}
    .calc-kit-next h3{font-family:var(--font-display);font-size:20px;margin-bottom:5px}
    .calc-kit-next p{margin:0;color:var(--ink-2);font-size:14px}
    .stock-plan-actions{display:grid;gap:14px;margin-top:20px;padding-top:20px;border-top:2px solid var(--main)}
    .stock-plan-actions h3{font-family:var(--font-display);font-size:22px}
    .stock-plan-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px}
    .stock-plan-link{display:grid;gap:5px;min-height:132px;padding:16px;border:1px solid var(--rule-2);border-radius:4px;background:#fff;color:var(--ink);text-decoration:none;transition:border-color .18s ease,transform .18s ease,box-shadow .18s ease}
    .stock-plan-link:hover{border-color:var(--accent);transform:translateY(-2px);box-shadow:0 8px 20px rgba(26,43,48,.08)}
    .stock-plan-link span,.stock-plan-link small{color:var(--muted)}
    .stock-plan-link span{font-size:12px;font-weight:800;letter-spacing:.08em}
    .stock-plan-link strong{font-family:var(--font-display);font-size:18px;color:var(--main)}
    .stock-plan-link small{font-size:12px;line-height:1.55}
    .plan-summary{display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin:0 0 16px;padding:14px 16px;border-left:4px solid var(--accent);background:#fff;border-top:1px solid var(--rule);border-right:1px solid var(--rule);border-bottom:1px solid var(--rule)}
    .plan-summary[hidden]{display:none}
    .plan-summary span{font-size:12px;font-weight:800;color:var(--accent-deep);letter-spacing:.08em}
    .plan-summary strong{font-family:var(--font-display);color:var(--main)}
    .plan-summary small{color:var(--muted)}

    /* faq */
    .faq details{border-bottom:1px solid var(--rule);padding:15px 2px}
    .home-faq{border-top:1px solid var(--rule);padding-top:30px}
    .faq summary{position:relative;font-weight:700;font-size:16.5px;cursor:pointer;list-style:none;padding-right:36px;color:var(--ink)}
    .faq summary::-webkit-details-marker{display:none}
    .faq summary::after{content:"+";position:absolute;right:6px;top:50%;transform:translateY(-50%);font-family:var(--font-display);font-size:24px;font-weight:600;color:var(--accent);transition:transform .25s ease}
    .faq details[open] summary::after{transform:translateY(-50%) rotate(45deg)}
    .faq details p{margin:10px 0 2px;color:var(--ink-2);max-width:860px}

    /* final note */
    .final-note{border-radius:4px}
    .final-note p{color:var(--ink-2)}
    .ad-note{font-size:12px;color:var(--muted);border-top:1px solid var(--rule);padding-top:14px}

    /* subpage: hero */
    .hero{padding:38px 2px 26px;border-bottom:1px solid var(--rule)}
    .hero h1{font-size:clamp(29px,4.4vw,46px);max-width:900px}
    .hero-meta{display:flex;gap:9px;flex-wrap:wrap;margin-top:18px}
    .hero-product{display:grid;gap:8px}
    .hero-product img{width:100%;height:96px;object-fit:contain;background:#fff;border:1px solid var(--rule)}
    .hero-product span{font-size:12px;font-weight:700;line-height:1.5}

    /* subpage: lists and steps */
    .checklist{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:10px;margin:14px 0 0;padding:0;list-style:none}
    .checklist li{background:#fff;border:1px solid var(--rule);border-radius:4px;padding:11px 14px 11px 38px;position:relative;font-size:14.5px}
    .checklist li::before{content:"✓";position:absolute;left:14px;top:10px;color:var(--accent-deep);font-weight:900}
    .stockpile-tool{padding:0;border:1px solid var(--rule-2);background:var(--card)}
    .stockpile-tool-head{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:22px;align-items:end;padding:22px 24px;border-bottom:1px solid var(--rule);background:var(--teal-soft)}
    .stockpile-tool-head p{margin:0;color:var(--ink-2)}
    .check-progress{display:grid;gap:4px;min-width:170px;text-align:right}
    .check-progress strong{font-family:var(--font-display);font-size:25px;color:var(--main)}
    .check-progress span{font-size:12px;color:var(--muted)}
    .checklist-groups{display:grid;grid-template-columns:1fr 1fr}
    .checklist-group{padding:22px 24px;border-bottom:1px solid var(--rule)}
    .checklist-group:nth-child(odd){border-right:1px solid var(--rule)}
    .checklist-group h2{font-size:21px;margin-bottom:12px}
    .checklist-group p{margin:0 0 12px;color:var(--muted);font-size:13px}
    .checklist-rows{display:grid;gap:0;border-top:1px solid var(--rule)}
    .checklist-row{display:grid;grid-template-columns:24px minmax(0,1fr) auto;gap:10px;align-items:start;padding:12px 2px;border-bottom:1px solid var(--rule);cursor:pointer}
    .checklist-row input{width:19px;height:19px;margin:3px 0 0;accent-color:var(--main)}
    .checklist-row strong,.checklist-row small{display:block}
    .checklist-row strong{font-size:15px;color:var(--ink)}
    .checklist-row small{margin-top:2px;color:var(--muted);font-size:12.5px;line-height:1.55}
    .check-state{margin-top:2px;color:var(--muted);font-size:11.5px;white-space:nowrap}
    .checklist-row:has(input:checked) strong{text-decoration:line-through;text-decoration-color:var(--rule-2);color:var(--muted)}
    .checklist-row:has(input:checked) .check-state{color:var(--main);font-weight:700}
    .facility-checks{padding:22px 24px;border-bottom:1px solid var(--rule)}
    .facility-picker{display:grid;grid-template-columns:minmax(0,1fr) minmax(220px,320px);gap:20px;align-items:end;margin-bottom:16px}
    .facility-picker label{display:grid;gap:6px;font-weight:700}
    .facility-select{min-height:46px;border:1px solid var(--rule-2);border-radius:4px;padding:0 12px;background:#fff;color:var(--main);font:700 16px var(--font-body)}
    .facility-panel{border-top:1px solid var(--rule)}
    .checklist-actions{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:20px 24px}
    .checklist-actions .notice{margin:0 0 0 auto;max-width:420px}
    .checklist-use{display:grid;grid-template-columns:repeat(3,1fr);gap:0;border:1px solid var(--rule);background:var(--card)}
    .checklist-use div{padding:18px;border-left:1px solid var(--rule)}
    .checklist-use div:first-child{border-left:0}
    .checklist-use strong,.checklist-use span{display:block}
    .checklist-use strong{color:var(--main);font-size:16px;margin-bottom:4px}
    .checklist-use span{color:var(--muted);font-size:13px}
    .steps{counter-reset:step;display:grid;gap:10px;margin:0;padding:0;list-style:none}
    .steps li{counter-increment:step;padding:12px 14px 12px 16px;border-left:3px solid var(--accent);background:var(--accent-soft);border-radius:0 4px 4px 0;font-size:14.5px}
    .steps li::before{content:counter(step) ".";font-family:var(--font-display);font-weight:700;color:var(--accent-deep);margin-right:8px}

    /* subpage: compare table */
    .compare-scroll{overflow-x:auto;border:1px solid var(--rule-2);border-radius:4px;background:#fff}
    .compare-table{width:100%;min-width:980px;border-collapse:collapse}
    .compare-table th,.compare-table td{padding:11px 12px;border-bottom:1px solid var(--rule);text-align:left;vertical-align:top}
    .compare-table th{background:var(--main);color:#f2ede0;font-size:12.5px;font-weight:700;letter-spacing:.04em;white-space:nowrap}
    .compare-table td{font-size:14px}
    .compare-table tbody tr:nth-child(even){background:rgba(14,61,73,.035)}
    .compare-table tr:last-child td{border-bottom:0}
    .table-product{font-weight:700;max-width:260px;overflow-wrap:anywhere}
    .compare-table:has(th:last-child:nth-child(-n+7)) .table-product{min-width:210px}
    .compare-table:has(th:last-child:nth-child(-n+7)) td:last-child{min-width:200px}
    [hidden]{display:none!important}

    /* subpage: product cards */
    .product-list{display:grid;gap:14px}
    .product{display:grid;grid-template-columns:150px minmax(0,1fr);gap:20px;align-items:start}
    .product-img{width:150px;height:150px;object-fit:contain;background:#fff;border:1px solid var(--rule);border-radius:4px;padding:8px}
    .product-img.placeholder{display:flex;align-items:center;justify-content:center;text-align:center;color:var(--muted);font-size:13px;background:var(--paper)}
    .product h2{font-size:19px;font-family:var(--font-body);font-weight:900;overflow-wrap:anywhere;margin-bottom:6px}
    .summary{margin:8px 0;color:var(--ink-2);font-size:14.5px}
    .fit-result{display:block;margin:8px 0;color:var(--accent-deep);font-size:13.5px;line-height:1.55}
    .product[data-fit-tier="demoted"] .fit-result{color:var(--muted)}
    .price{font-family:var(--font-display);font-size:26px;font-weight:700;color:var(--main);margin:8px 0}
    .facts{display:flex;flex-wrap:wrap;gap:8px;margin:10px 0}
    .fact{border:1px solid var(--rule);border-radius:999px;padding:3px 11px;font-size:12.5px;background:var(--card);color:var(--ink-2)}
    .spec-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:8px;margin:12px 0 14px}
    .spec-grid div{background:var(--paper);border:1px solid var(--rule);border-radius:4px;padding:9px 10px}
    .spec-grid span{display:block;font-size:11.5px;color:var(--muted);letter-spacing:.04em}
    .spec-grid strong{display:block;color:var(--ink);font-size:13.5px;line-height:1.5}
    .empty{border:1px dashed var(--rule-2);background:var(--accent-soft)}

    /* subpage: related links + cards */
    .link-list{display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:10px}
    .link-list a{position:relative;background:var(--card);border:1px solid var(--rule);border-radius:4px;padding:13px 34px 13px 14px;text-decoration:none;font-weight:700;font-size:14.5px;color:var(--main);transition:border-color .18s ease,transform .18s ease}
    .link-list a::after{content:"→";position:absolute;right:12px;top:50%;transform:translateY(-50%);color:var(--rule-2);transition:color .18s ease}
    .link-list a:hover{border-color:var(--accent);transform:translateY(-1px)}
    .link-list a:hover::after{color:var(--accent)}
    .scenario-card{display:grid;grid-template-columns:74px 1fr;gap:12px;align-items:center}
    .scenario-card img{width:74px;height:74px;object-fit:contain;background:#fff;border:1px solid var(--rule);border-radius:4px;padding:6px}
    .lane-card{display:grid;grid-template-columns:92px 1fr;gap:14px;align-items:center}
    .lane-card img{width:92px;height:92px;object-fit:contain;background:#fff;border:1px solid var(--rule);border-radius:4px;padding:7px}

    /* page jump nav + buying flow + stock check + share */
    .jump-nav{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:18px;padding-top:14px;border-top:1px solid var(--rule)}
    .jump-nav span{font-size:12px;font-weight:900;letter-spacing:.1em;color:var(--muted);margin-right:2px}
    .decision-strip.flow{grid-template-columns:repeat(4,minmax(0,1fr));border-top:1px solid var(--rule)}
    .share-bar{display:flex;justify-content:space-between;align-items:center;gap:14px;flex-wrap:wrap;margin-top:44px;padding:16px 2px;border-top:1px solid var(--rule);border-bottom:1px solid var(--rule)}
    .share-bar strong{font-family:var(--font-display);font-weight:700;font-size:18px;color:var(--main);margin-right:10px}
    .share-buttons{display:flex;gap:8px;flex-wrap:wrap}
    .share-buttons a,.share-buttons button{display:inline-flex;align-items:center;gap:8px;min-height:40px;padding:8px 15px;border:1px solid var(--rule-2);border-radius:999px;background:var(--card);color:var(--main);font-family:var(--font-body);font-size:13px;font-weight:700;text-decoration:none;cursor:pointer;transition:border-color .18s ease,transform .18s ease,background .18s ease}
    .share-buttons a::before,.share-buttons button::before{content:"";width:7px;height:7px;flex:none;background:var(--accent);transform:rotate(45deg)}
    .share-buttons a:hover,.share-buttons button:hover{border-color:var(--accent);transform:translateY(-1px)}
    .share-buttons button.copied{background:var(--accent-soft);border-color:#e2b071;color:var(--accent-deep)}
    .fill-list strong{display:block;color:var(--main);font-size:15px}
    .fill-list .sub{display:block;font-size:12px;font-weight:500;color:var(--muted);margin-top:2px}

    /* primary sources */
    .source-references{padding:28px 0;border-top:1px solid var(--rule);border-bottom:1px solid var(--rule)}
    .source-references .source-intro{max-width:760px;color:var(--ink-2);margin:0}
    .source-list{display:grid;grid-template-columns:repeat(auto-fit,minmax(250px,1fr));gap:0 24px;margin:18px 0 0;padding:0;list-style:none;border-top:1px solid var(--rule)}
    .source-list li{padding:15px 0;border-bottom:1px solid var(--rule)}
    .source-list a{display:inline;font-weight:700;color:var(--main);text-decoration-thickness:1px;text-underline-offset:4px}
    .source-list span,.source-list small{display:block}
    .source-list span{margin-top:4px;color:var(--muted);font-size:12px}
    .source-list small{margin-top:7px;color:var(--ink-2);font-size:13px;line-height:1.65}

    /* paid stockpile kit */
    .kit-hero{display:grid;grid-template-columns:minmax(0,1.05fr) minmax(360px,.95fr);gap:42px;align-items:center;padding:54px 0 38px;border-bottom:1px solid var(--rule)}
    .kit-hero>*{min-width:0}
    .kit-hero h1{font-size:clamp(34px,4.7vw,56px);max-width:780px}
    .kit-hero .lead{max-width:720px}
    .kit-price{display:flex;align-items:baseline;gap:10px;margin:24px 0 16px;color:var(--main)}
    .kit-price strong{font-family:var(--font-display);font-size:36px;line-height:1}
    .kit-price span{font-size:13px;color:var(--muted)}
    .kit-cta{display:flex;gap:12px;align-items:center;flex-wrap:wrap}
    .kit-visual{margin:0;background:#fff;border:1px solid var(--rule-2);padding:10px;box-shadow:var(--shadow);transform:rotate(.35deg)}
    .kit-visual img{display:block;width:100%;height:auto;border:1px solid #e9e6dc}
    .kit-visual figcaption{padding:9px 4px 2px;font-size:12px;color:var(--muted)}
    .kit-outcomes{display:grid;grid-template-columns:repeat(4,1fr);gap:0;border:1px solid var(--rule);background:var(--card)}
    .kit-outcome{padding:18px;border-left:1px solid var(--rule)}
    .kit-outcome:first-child{border-left:0}
    .kit-outcome strong{display:block;color:var(--main);font-size:16px;margin-bottom:4px}
    .kit-outcome span{display:block;color:var(--muted);font-size:13px;line-height:1.6}
    .kit-gallery{display:grid;grid-template-columns:repeat(3,1fr);gap:16px}
    .kit-shot{margin:0;background:var(--card);border:1px solid var(--rule);padding:8px}
    .kit-shot img{display:block;width:100%;aspect-ratio:16/10;object-fit:cover;object-position:top;background:#fff;border:1px solid #e9e6dc}
    .kit-shot figcaption{padding:10px 4px 4px;font-size:13px;font-weight:700;color:var(--ink-2)}
    .kit-sheet-list{display:grid;grid-template-columns:repeat(4,1fr);border-top:1px solid var(--rule);border-left:1px solid var(--rule);margin:16px 0 0;padding:0;list-style:none}
    .kit-sheet-list li{padding:13px 14px;border-right:1px solid var(--rule);border-bottom:1px solid var(--rule);font-size:13.5px;background:var(--card)}
    .kit-sheet-list strong{display:block;color:var(--main);margin-bottom:2px}
    .kit-example{background:var(--main);color:#fff;border:1px solid var(--main);padding:20px}
    .kit-example .eyebrow{color:#f2b679}
    .kit-example h3{font-family:var(--font-display);font-size:24px;margin-bottom:14px}
    .kit-example dl{display:grid;grid-template-columns:1fr auto;gap:7px 16px;margin:0;padding-top:12px;border-top:1px solid rgba(255,255,255,.25)}
    .kit-example dt{font-size:13px;color:#dbe5e3}
    .kit-example dd{margin:0;font-weight:700}
    .kit-example .sample-total{font-size:21px;color:#f5b36d}
    .kit-example small{display:block;margin-top:12px;color:#dbe5e3;line-height:1.55}
    .kit-steps{counter-reset:kit-step;display:grid;grid-template-columns:repeat(5,1fr);border-top:1px solid var(--rule);border-bottom:1px solid var(--rule)}
    .kit-steps li{list-style:none;counter-increment:kit-step;padding:20px 16px;border-left:1px solid var(--rule);font-size:14px}
    .kit-steps li:first-child{border-left:0}
    .kit-steps li::before{content:"0" counter(kit-step);display:block;color:var(--accent-deep);font-family:var(--font-display);font-size:20px;font-weight:700;margin-bottom:6px}
    .kit-terms{display:grid;grid-template-columns:1fr 1fr;gap:18px}
    .kit-terms ul{margin:8px 0 0;padding-left:1.25em}
    .kit-terms li{margin:.35em 0}
    .kit-final{display:grid;grid-template-columns:1fr auto;gap:24px;align-items:center;background:var(--main);color:#fdfbf4;border-color:var(--main)}
    .kit-final h2,.kit-final p{color:inherit}
    .kit-final .button{background:var(--accent);border-color:var(--accent);color:#fff}

    /* entrance */
    @keyframes rise{from{opacity:0;transform:translateY(14px)}to{opacity:1;transform:translateY(0)}}
    .hero-main>*,.hero>*{animation:rise .55s ease both}
    .hero-main>:nth-child(2),.hero>:nth-child(2){animation-delay:.06s}
    .hero-main>:nth-child(3),.hero>:nth-child(3){animation-delay:.12s}
    .hero-main>:nth-child(4),.hero>:nth-child(4){animation-delay:.18s}
    .hero-main>:nth-child(5),.hero>:nth-child(5){animation-delay:.24s}
    .hero-main>:nth-child(6){animation-delay:.3s}
    .hero-shopping{animation:rise .55s ease .2s both}
    @media (prefers-reduced-motion:reduce){*,::before,::after{animation:none!important;transition:none!important}html{scroll-behavior:auto}}

    @media(min-width:761px) and (max-width:900px){
      .home-hero{grid-template-columns:1fr}
      .hero-main{padding:44px 8px 34px}
      .hero-shopping{border-left:0;border-top:1px solid var(--rule)}
      .route-board,.split-proof{grid-template-columns:1fr;gap:20px}
      .hero-main h1{max-width:680px}
      .kit-hero{grid-template-columns:1fr;gap:24px}
      .kit-outcomes{grid-template-columns:1fr 1fr}
      .kit-outcome:nth-child(odd){border-left:0}
      .kit-outcome:nth-child(n+3){border-top:1px solid var(--rule)}
      .kit-steps{grid-template-columns:1fr 1fr}
      .kit-steps li:nth-child(odd){border-left:0}
      .kit-steps li:nth-child(n+3){border-top:1px solid var(--rule)}
    }
    @media(max-width:760px){
      main{width:100%;min-width:0;padding:14px 14px 48px;max-width:100%}
      body::before{height:4px}
      .site-head{align-items:flex-start;flex-direction:column;gap:8px}
      .site-head,.nav,.hero,.hero>*,.hero-meta,.jump-nav{width:100%;min-width:0;max-width:100%}
      .nav{gap:12px;flex-wrap:wrap}
      .nav a,.button,.small-button{white-space:normal}
      .home-hero{grid-template-columns:1fr}
      .hero-main{padding:30px 2px 28px}
      .hero-main h1{font-size:clamp(30px,8.6vw,38px);line-height:1.24;word-break:normal;overflow-wrap:anywhere}
      .hero-main .hero-sub{font-size:16.5px;line-height:1.75}
      .hero-actions{width:100%;margin-top:18px}
      .hero-actions .button{width:100%;max-width:100%}
      .hero-actions .button.secondary{width:auto}
      .compare-scroll{overflow:visible;border:0;background:transparent}
      .compare-table{display:block;width:100%;min-width:0}
      .compare-table thead{display:none}
      .compare-table tbody{display:grid;gap:12px}
      .compare-table tr{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:8px 12px;padding:16px;background:#fff;border:1px solid var(--rule-2);border-radius:4px}
      .compare-table td{display:none;padding:0;border:0;font-size:14px}
      .compare-table td:nth-child(1),.compare-table td:nth-child(2),.compare-table td:nth-child(3),.compare-table td:nth-child(7),.compare-table td:nth-child(10){display:block}
      .compare-table td:nth-child(1),.compare-table td:nth-child(10){grid-column:1/-1}
      .compare-table td:nth-child(1){font-size:16px;max-width:none}
      .compare-table td:nth-child(2)::before{content:"分類：";font-size:12px;color:var(--ink-3)}
      .compare-table td:nth-child(3)::before{content:"価格：";font-size:12px;color:var(--ink-3)}
      .compare-table td:nth-child(7)::before{content:"容量・回数：";font-size:12px;color:var(--ink-3)}
      .compare-table td:nth-child(10){padding-top:10px;border-top:1px solid var(--rule)}
      /* Category-specific tables retain all columns and scroll within their container. */
      .compare-scroll:has(th:last-child:nth-child(-n+7)){overflow-x:auto;border:1px solid var(--rule);background:var(--card)}
      .compare-table:has(th:last-child:nth-child(-n+7)){display:table;min-width:700px}
      .compare-table:has(th:nth-child(6)):has(th:last-child:nth-child(-n+7)){min-width:1200px}
      .compare-table:has(th:last-child:nth-child(-n+7)) thead{display:table-header-group}
      .compare-table:has(th:last-child:nth-child(-n+7)) tbody{display:table-row-group}
      .compare-table:has(th:last-child:nth-child(-n+7)) tr{display:table-row;padding:0;border:0}
      .compare-table:has(th:last-child:nth-child(-n+7)) td{display:table-cell;padding:12px;font-size:16px;border-bottom:1px solid var(--rule)}
      .compare-table:has(th:last-child:nth-child(-n+7)) td::before{content:none}
      .hero-stats{gap:14px}
      .search-box{grid-template-columns:1fr}
      .hero-shopping{padding:22px 4px;border-left:0;border-top:1px solid var(--rule)}
      .stock-plan-grid{grid-template-columns:1fr}
      .stock-plan-link{min-height:0}
      .shopping-head{display:grid;gap:2px}
      .showcase-grid{grid-template-columns:1fr 1fr;grid-template-rows:auto}
      .showcase-card{grid-template-columns:1fr;grid-template-rows:112px auto auto;align-items:start;padding:0;border-bottom:0}
      .showcase-card:first-child{grid-column:1/-1;grid-row:auto;grid-template-columns:112px 1fr;grid-template-rows:auto auto;padding:0 0 14px;border-right:0;border-bottom:1px solid var(--rule-2)}
      .showcase-card:first-child img{grid-row:span 2}
      .showcase-card img,.showcase-card:first-child img{height:112px}
      .showcase-card em{white-space:normal}
      .decision-strip{grid-template-columns:1fr}
      .decision-strip div{border-left:0;border-top:1px solid var(--rule);padding-left:56px}
      .decision-strip div:first-child{border-top:0;padding-left:56px}
      .decision-strip div::before,.decision-strip div:first-child::before{left:8px}
      .route-board,.split-proof{grid-template-columns:1fr;gap:18px}
      .route-tiles{grid-template-columns:1fr}
      .route-tile{grid-template-columns:70px 1fr}
      .route-tile img{width:70px;height:70px}
      .proof-list div{grid-template-columns:1fr;gap:2px}
      .check-strip{grid-template-columns:1fr 1fr}
      .check-strip div{border-top:1px solid var(--rule)}
      .check-strip div:nth-child(-n+2){border-top:0}
      .check-strip div:nth-child(odd){border-left:0}
      .starter-card{grid-template-columns:92px minmax(0,1fr);gap:12px}
      .starter-card img{width:92px;height:88px}
      #popular .grid{grid-template-columns:1fr}
      .section-title{display:block}
      .decision-strip.flow{grid-template-columns:1fr}
      .share-bar{flex-direction:column;align-items:flex-start;gap:10px}
      .jump-nav{gap:6px;overflow:visible}
      .hero-meta .pill,.jump-nav .chip{max-width:100%;white-space:normal;overflow-wrap:anywhere}
      .source-list{grid-template-columns:1fr}
      .two{grid-template-columns:1fr}
      .estimate-grid{grid-template-columns:1fr 1fr}
      .stockpile-tool-head{grid-template-columns:1fr;align-items:start;padding:18px}
      .check-progress{text-align:left;min-width:0}
      .checklist-groups{grid-template-columns:1fr}
      .checklist-group,.checklist-group:nth-child(odd){padding:18px;border-right:0}
      .facility-checks{padding:18px}
      .facility-picker{grid-template-columns:1fr}
      .checklist-actions{display:grid;padding:18px}
      .checklist-actions .button{width:100%;justify-content:center;text-align:center}
      .checklist-actions .notice{margin:0}
      .checklist-use{grid-template-columns:1fr}
      .checklist-use div,.checklist-use div:first-child{border-left:0}
      .checklist-use div+div{border-top:1px solid var(--rule)}
      .calc-kit-next{grid-template-columns:1fr}
      .calc-kit-next .button{width:100%;white-space:normal;text-align:center}
      .hero{padding:26px 2px 20px}
      .hero h1{width:100%;font-size:clamp(25px,7.1vw,30px);max-width:100%;white-space:normal;word-break:break-all;line-break:anywhere;overflow-wrap:anywhere}
      .lead{font-size:16px}
      .scenario-card{grid-template-columns:72px 1fr}
      .scenario-card img{width:72px;height:72px}
      .lane-card{grid-template-columns:82px 1fr}
      .lane-card img{width:82px;height:82px}
      .product{grid-template-columns:88px minmax(0,1fr);gap:10px}
      .product-img{width:88px;height:88px}
      .product .button{width:100%;padding-inline:10px;white-space:normal;text-align:center;line-height:1.45}
      .product h2{font-size:17px}
      .card{padding:18px}
      .kit-hero{grid-template-columns:1fr;gap:20px;padding:34px 0 28px}
      .kit-hero h1{font-size:clamp(30px,8.2vw,38px)}
      .kit-cta{display:grid;justify-items:start}
      .kit-cta .notice{display:block}
      .kit-visual{transform:none}
      .kit-outcomes,.kit-gallery,.kit-steps,.kit-terms,.kit-sheet-list{grid-template-columns:1fr}
      .kit-outcome,.kit-outcome:first-child,.kit-steps li,.kit-steps li:first-child{border-left:0}
      .kit-outcome+.kit-outcome,.kit-steps li+li{border-top:1px solid var(--rule)}
      .kit-final{grid-template-columns:1fr}
      .kit-final .button{width:100%}
    }
    @media(max-width:340px){
      .hero-main h1{font-size:28px;word-break:normal;overflow-wrap:break-word}
      .button,.small-button{width:100%;justify-content:center;line-height:1.45}
      .showcase-card em{white-space:normal}
    }
    @media print{
      @page{size:A4;margin:12mm}
      body{background:#fff;font-size:11pt;line-height:1.55}
      body::before,body::after,.site-head,.affiliate-disclosure,.breadcrumb,.hero-actions,.jump-nav,.share-bar,.site-footer,.checklist-actions,.print-hide{display:none!important}
      main{max-width:none;padding:0}
      .hero{padding:0 0 12px}
      .hero h1{font-size:23pt}
      .lead{font-size:11pt}
      .section{margin-top:16px}
      .card,.stockpile-tool,.checklist-use{box-shadow:none;background:#fff}
      .stockpile-tool-head,.checklist-group,.facility-checks{padding:10px 12px}
      .checklist-groups{grid-template-columns:1fr 1fr}
      .checklist-group{break-inside:avoid}
      .checklist-row{padding:7px 0;break-inside:avoid}
      .checklist-row input{appearance:none;border:1px solid #555;width:14px;height:14px}
      .checklist-row input:checked::after{content:"✓";display:block;font-size:12px;line-height:12px;text-align:center}
      .check-state{display:none}
      .facility-panel[hidden]{display:none!important}
      .source-references,.faq{break-before:page}
      a{color:#000;text-decoration:none}
    }${options.waterProducts ? '\n    [data-water-products] .product{display:flow-root}[data-water-products] .product-img{float:right;width:100px;height:100px;margin:0 0 12px 16px}[data-water-products] h3{overflow-wrap:anywhere}[data-water-products] .product .button{min-height:48px;max-width:100%;white-space:normal}' : ''}
  </style>
</head>
<body><main><header class="site-head"><a class="brand" href="${siteUrl}/">事業所防災ナビ</a><nav class="nav"><a href="${siteUrl}/#disasters">災害別</a><a href="${siteUrl}/#categories">カテゴリ</a><a href="${siteUrl}/#quantity">人数別目安</a><a href="${siteUrl}/#popular">よく使う比較</a></nav></header>${affiliateDisclosure}${breadcrumb}${body}${sharing}${siteFooter()}${clientScript(hasAmazonLinks,body.includes('class="stock-offers"'),body.includes('data-procurement-entry'),body.includes('data-meal-summary'))}</main></body>
</html>`;
}

function analyticsHead() {
  return `<script async src="https://www.googletagmanager.com/gtag/js?id=${gaMeasurementId}"></script>
  <script>
    window.dataLayer = window.dataLayer || [];
    function gtag(){dataLayer.push(arguments);}
    gtag('js', new Date());
    gtag('config', '${gaMeasurementId}');
  </script>`;
}

function siteFooter() {
  return `<footer class="site-footer"><span>© 2026 事業所防災ナビ</span><nav aria-label="サイト情報"><a href="${siteUrl}/site-policy.html">サイト情報・広告掲載・プライバシー</a></nav></footer>`;
}

function shareSection(title, canonical) {
  const shareUrl = encodeURIComponent(canonical);
  const shareText = encodeURIComponent(`${title} | 事業所防災ナビ`);
  return `<section class="share-bar" aria-label="このページを共有">
    <div><strong>このページを共有</strong><span class="notice">備蓄の相談や社内での検討にそのまま使えます</span></div>
    <div class="share-buttons">
      <a href="https://twitter.com/intent/tweet?text=${shareText}&amp;url=${shareUrl}" target="_blank" rel="noopener" data-share="x">Xで共有</a>
      <a href="https://social-plugins.line.me/lineit/share?url=${shareUrl}" target="_blank" rel="noopener" data-share="line">LINEで送る</a>
      <a href="https://www.facebook.com/sharer/sharer.php?u=${shareUrl}" target="_blank" rel="noopener" data-share="facebook">Facebookで共有</a>
      <button type="button" data-copy-url="${esc(canonical)}">リンクをコピー</button>
    </div>
  </section>`;
}

const stockCoreLinks = [
  { slug: 'toilet-office', label: '簡易トイレ', point: '1人1日5回 × 人数 × 日数で確認' },
  { slug: 'water-food-stock', label: '保存水・非常食', point: '水3L・3食 × 人数 × 日数で確認' },
  { slug: 'blackout-power', label: '停電対策・電源', point: '使う機器の出力と時間から逆算' },
  { slug: 'kitaku-konnansha', label: '防寒・待機用品', point: '毛布・保温シートは1人1枚が目安' },
  { slug: 'restaurant-dansui', label: '衛生・断水対策', point: '手指衛生と片付け用の水を分ける' }
];

function stockCheckSection(currentSlug) {
  const links = stockCoreLinks
    .filter((item) => item.slug !== currentSlug && pageBySlug(item.slug))
    .map((item) => `<a href="${siteUrl}/pages/${item.slug}.html"><strong>${esc(item.label)}</strong><span class="sub">${esc(item.point)}</span></a>`)
    .join('');
  if (!links) return '';
  return `<section class="section"><div class="section-title"><div><p class="eyebrow">揃え漏れチェック</p><h2>あわせて確認したい備蓄</h2></div><p class="notice">水・食料・トイレ・電源・防寒に漏れがないかを確認</p></div><div class="link-list fill-list">${links}</div></section>`;
}

function sourceKeysFor(slug = '') {
  if (slug === 'hoikuen-bousai') return ['nurseryMealPlan', 'nurseryFoodGuide', 'nurseryAllergyGuide', 'childChoking', 'workplaceGuideline', 'stockpilePortal'];
  if (/toilet/.test(slug)) return ['toiletStockpileGuide', 'toiletGuideline', 'workplaceGuideline', 'stockpilePortal'];
  if (/dansui|water-outage/.test(slug)) return ['toiletGuideline', 'workplaceGuideline', 'stockpilePortal'];
  if (/portable-power|blackout|power-outage|typhoon/.test(slug)) return ['batterySafety', 'workplaceGuideline', 'stockpilePortal'];
  if (/emergency-food/.test(slug)) return ['workplaceGuideline', 'foodStockGuide', 'foodAllergyGuide'];
  return ['workplaceGuideline', 'toiletGuideline', 'stockpilePortal'];
}

function sourceUrlsFor(slug = '') {
  return sourceKeysFor(slug).map((key) => publicSources[key].url);
}

function sourceSection(slug = '') {
  const items = sourceKeysFor(slug).map((key) => {
    const source = publicSources[key];
    const note = slug === 'hoikuen-bousai' && key === 'workplaceGuideline'
      ? '職員・成人の備蓄を考えるための参考資料です。園児の食数や飲水量の基準ではありません。'
      : source.note;
    return `<li><a href="${esc(source.url)}" target="_blank" rel="noopener">${esc(source.title)}</a><span>${esc(source.publisher)}</span><small>${esc(note)}</small></li>`;
  }).join('');
  const intro = slug === 'hoikuen-bousai'
    ? '園の食事提供計画、年齢別の食べ方、原材料表示、のどに詰まる危険を確認できる公的資料です。園の備蓄計画と園児ごとの食事条件に合わせて確認してください。'
    : /emergency-food/.test(slug)
    ? '事業所の3日分の食数、アルファ米などの調理方法、食物アレルギーへの配慮を確認できる公的資料です。施設の人数と運用に合わせて確認してください。'
    : '3日分、水量、食数、トイレや毛布の考え方を確認できる公的資料です。地域、建物、施設運用によって必要量は変わるため、自治体や施設の計画とあわせて確認してください。';
  return `<section class="section source-references" aria-labelledby="public-sources-title">
    <div class="section-title"><div><p class="eyebrow">公的資料</p><h2 id="public-sources-title">数量・備蓄期間を決めるときの根拠</h2></div></div>
    <p class="source-intro">${esc(intro)}</p>
    <ul class="source-list">${items}</ul>
  </section>`;
}

function clientScript(hasAmazonLinks = false, hasStockOffers = false, hasOrderEstimate = false, hasMealSummary = false) {
  return `<script>
    (function(){
      function trackEvent(name, params){
        if(typeof window.gtag !== 'function') return;
        window.gtag('event', name, Object.assign({
          page_path: window.location.pathname,
          page_title: document.title
        }, params || {}));
      }
      function cleanText(value){ return String(value || '').replace(/\\s+/g,' ').trim().slice(0,120); }
      function anchorText(anchor){ return cleanText(anchor.getAttribute('aria-label') || anchor.textContent || anchor.href); }
      function ctaLocation(anchor){
        ${hasStockOffers ? "if(anchor.closest('.stock-offers')) return 'stock_offer';\n        " : ''}if(anchor.closest('[data-procurement-candidate]')) return 'procurement_candidate';
        if(anchor.closest('.compare-scroll')) return 'comparison_table';
        if(anchor.closest('.quick-picks')) return 'quick_pick';
        if(anchor.closest('.product')) return 'product_card';
        if(anchor.classList.contains('hero-product')) return 'hero_product';
        if(anchor.classList.contains('showcase-card')) return 'showcase_card';
        return 'affiliate_link';
      }
      function productParams(anchor){
        var plan=stockPlanValues();
        return {
          product_id: cleanText(anchor.dataset.productId || anchor.dataset.productName),
          product_name: cleanText(anchor.dataset.productName || anchor.closest('.product,.showcase-card,.hero-product')?.textContent || anchorText(anchor)),
          product_price: Number(anchor.dataset.productPrice || 0),
          variable_price: anchor.dataset.variablePrice || 'false',
          product_category: anchor.dataset.productCategory || '',
          product_position: Number(anchor.dataset.productPosition || 0),
          cta_location: ctaLocation(anchor),
          link_text: anchorText(anchor),
          destination: anchor.href,
          stock_plan_active: plan.active ? 'true' : 'false',
          stock_plan_people: plan.people,
          stock_plan_days: plan.days,
          stock_plan_toilet_uses: plan.toilet
        };
      }
      function ecommerceItem(params){
        return {
          item_id: params.product_id || params.product_name,
          item_name: params.product_name,
          item_category: params.product_category,
          item_list_name: params.cta_location,
          index: params.product_position ? params.product_position - 1 : undefined,
          price: params.product_price || undefined
        };
      }
      var stockPlanActive=false;
      var stockPlanState={ staff:10, days:1, visitors:0 };
      function numberValue(id, fallback){ var el=document.getElementById(id); var value=el ? Number(el.value) : fallback; return Number.isFinite(value) && value >= 0 ? value : fallback; }
      function stockPlanValues(){
        var staff=numberValue('staffCount',stockPlanState.staff);
        var days=Math.max(1,numberValue('daysCount',stockPlanState.days));
        var visitors=numberValue('visitorCount',stockPlanState.visitors);
        stockPlanState={ staff:staff, days:days, visitors:visitors };
        var people=staff+visitors;
        return { active:stockPlanActive, staff:staff, visitors:visitors, people:people, days:days, water:people*days*3, food:people*days*3, toilet:people*days*5, blankets:people };
      }
      var productFitTracked=false;
      function currentPageSlug(){
        var match=window.location.pathname.match(/\\/pages\\/([^/]+)\\.html$/);
        return match ? match[1] : '';
      }
      function yen(value){
        return Number(value || 0).toLocaleString('ja-JP')+'円';
      }
      function productFitFor(element, plan, slug){
        var tier=element.dataset.fitTier || 'demoted';
        var tierRank=tier==='preferred' ? 0 : tier==='supplementary' ? 1 : 2;
        var price=Number(element.dataset.unitPrice || 0);
        var text=tier==='preferred' ? '条件が読み取りやすい候補' : tier==='supplementary' ? '単品補充・組み合わせ候補' : '仕様を販売ページで要確認';
        var score=tierRank*1000000000;
        var matched=false;
        if(slug==='toilet-office'){
          var uses=Number(element.dataset.toiletUses || 0);
          if(plan.people<=0){
            text='従業員・職員または来客・利用者を1人以上入力';
            score+=900000000;
          }else if(element.dataset.toiletPurchaseEligible!=='true'){
            text='必要な'+plan.toilet.toLocaleString('ja-JP')+'回分に対し、同梱品・選択数量・価格を販売ページで確認';
            score+=900000000;
          }else if(uses>0){
            var units=Math.max(1,Math.ceil(plan.toilet/uses));
            var supplied=units*uses;
            var estimated=price>0 ? units*price : 0;
            text=plan.toilet.toLocaleString('ja-JP')+'回分の目安：'+uses.toLocaleString('ja-JP')+'回分を'+units.toLocaleString('ja-JP')+'点';
            if(supplied!==plan.toilet) text+='（合計'+supplied.toLocaleString('ja-JP')+'回分）';
            if(estimated>0) text+='・概算'+yen(estimated);
            score+=estimated>0 ? estimated : 500000000;
            score+=(supplied-plan.toilet)*10;
            matched=tier==='preferred';
          }else{
            text='必要な'+plan.toilet.toLocaleString('ja-JP')+'回分と、販売ページの入数を照合';
            score+=900000000;
          }
        }else if(slug==='portable-power-kaigo'){
          var productWh=Number(element.dataset.powerWh || 0);
          var productOutput=Number(element.dataset.outputW || 0);
          var requiredWh=Number(plan.requiredWh || 0);
          var requiredOutput=Number(plan.watts || 0);
          if(requiredWh<=0 || requiredOutput<=0){
            text='消費電力と使用時間を入力';
            score=900000000;
          }else if(productWh>0 && productOutput>0){
            var capacityEnough=productWh>=requiredWh;
            var outputEnough=productOutput>=requiredOutput;
            if(capacityEnough && outputEnough){
              text=requiredWh.toLocaleString('ja-JP')+'Wh以上・'+requiredOutput.toLocaleString('ja-JP')+'W対応候補';
              score=tierRank*10000000+(price>0 ? price : 5000000)+(productWh-requiredWh);
              matched=true;
            }else{
              var shortage=[];
              if(!capacityEnough) shortage.push('容量'+productWh.toLocaleString('ja-JP')+'Wh');
              if(!outputEnough) shortage.push('出力'+productOutput.toLocaleString('ja-JP')+'W');
              text=shortage.join('・')+'のため入力条件に不足';
              score=800000000+Math.max(0,requiredWh-productWh)*100+Math.max(0,requiredOutput-productOutput);
            }
          }else{
            text='容量または定格出力を販売ページで確認';
            score=1500000000;
          }
        }else if(slug==='office-bichiku'){
          var capacity=Number(element.dataset.peopleCapacity || 0);
          var stockDays=Number(element.dataset.stockDays || 0);
          if(plan.people<=0){
            text='従業員・職員または来客・利用者を1人以上入力';
            score+=900000000;
          }else if(capacity>0 && stockDays>0){
            var peopleUnits=Math.max(1,Math.ceil(plan.people/capacity));
            var dayUnits=Math.max(1,Math.ceil(plan.days/stockDays));
            var setUnits=peopleUnits*dayUnits;
            var covered=setUnits*capacity;
            var setTotal=price>0 ? setUnits*price : 0;
            text=plan.people.toLocaleString('ja-JP')+'人・'+plan.days.toLocaleString('ja-JP')+'日分の目安：'+capacity.toLocaleString('ja-JP')+'人・'+stockDays.toLocaleString('ja-JP')+'日用を'+setUnits.toLocaleString('ja-JP')+'セット';
            if(setTotal>0) text+='・概算'+yen(setTotal);
            score+=setTotal>0 ? setTotal : 500000000;
            score+=(covered-(plan.people*dayUnits))*100;
            matched=tier==='preferred';
          }else if(capacity>0){
            var minimumSets=Math.max(1,Math.ceil(plan.people/capacity));
            text=plan.people.toLocaleString('ja-JP')+'人分なら'+capacity.toLocaleString('ja-JP')+'人用を'+minimumSets.toLocaleString('ja-JP')+'セット以上。何日分かは販売ページで確認';
            score+=800000000;
          }else{
            text='セットの対象人数・備蓄日数を販売ページで確認';
            score+=900000000;
          }
        }
        return { text:text, score:score, matched:matched };
      }
      function sortProductChildren(parent){
        var children=Array.prototype.filter.call(parent.children,function(child){ return child.matches('[data-product-fit]'); });
        children.forEach(function(child,index){
          if(!child.dataset.initialOrder) child.dataset.initialOrder=String(index);
        });
        if(children.length>1){
          children.sort(function(a,b){
            return Number(a.dataset.fitScore || 0)-Number(b.dataset.fitScore || 0)
              || Number(a.dataset.initialOrder || 0)-Number(b.dataset.initialOrder || 0);
          });
        }
        var isQuickPicks=Boolean(parent.closest('.quick-picks'));
        children.forEach(function(child,index){
          parent.appendChild(child);
          child.hidden=isQuickPicks && (index>=3 || (currentPageSlug()==='portable-power-kaigo' && child.dataset.fitMatched!=='true'));
          child.querySelectorAll('a[data-product-position]').forEach(function(anchor){
            anchor.dataset.productPosition=String(index+1);
          });
        });
      }
      function updateProductFit(plan){
        var slug=currentPageSlug();
        if(!plan.active || !['toilet-office','office-bichiku','portable-power-kaigo'].includes(slug)) return;
        var matchedProducts=new Set();
        document.querySelectorAll('[data-product-fit]').forEach(function(element){
          var result=productFitFor(element,plan,slug);
          element.dataset.fitScore=String(result.score);
          element.dataset.fitMatched=String(result.matched);
          var label=element.querySelector('[data-fit-result]');
          if(label) label.textContent=result.text;
          if(slug==='portable-power-kaigo'){
            element.querySelectorAll('a[data-product-id]').forEach(function(anchor){
              anchor.textContent=plan.requiredWh<=0 || plan.watts<=0 ? '出力・容量を楽天で確認' : result.matched
                ? plan.requiredWh.toLocaleString('ja-JP')+'Wh以上・'+plan.watts.toLocaleString('ja-JP')+'W対応候補を楽天で確認'
                : 'この商品の容量・出力を楽天で確認';
            });
          }
          if(result.matched) matchedProducts.add(element.dataset.productKey || element.textContent);
        });
        document.querySelectorAll('.compare-table tbody,.product-list').forEach(sortProductChildren);
        var matchedCount=matchedProducts.size;
        var powerStatus=document.getElementById('powerMatchStatus');
        if(powerStatus){
          var shown=document.querySelectorAll('#power-candidates .quick-pick-candidate:not([hidden])').length;
          powerStatus.textContent=shown>0 ? '入力した容量・出力の数値条件で、'+shown+'候補を表示。起動時電力や接続機器との適合は購入前に確認してください。' : '入力した数値条件に合う先頭候補はありません。機器の消費電力と使用時間を確認し、全候補の仕様や別の容量帯を販売店に相談してください。';
        }
        if(!productFitTracked && matchedCount>0){
          productFitTracked=true;
          trackEvent('matched_candidate_view',{
            comparison_slug:slug,
            matched_candidate_count:matchedCount,
            people_count:plan.people,
            days_count:plan.days,
            required_toilet_uses:slug==='toilet-office' ? plan.toilet : undefined,
            required_power_wh:slug==='portable-power-kaigo' ? plan.requiredWh : undefined,
            required_output_w:slug==='portable-power-kaigo' ? plan.watts : undefined
          });
        }
      }
      function setPlanInputsFromUrl(){
        var params;
        try { params=new URLSearchParams(window.location.search); } catch(e) { return; }
        var found=false;
        [['staff','staffCount',100000],['days','daysCount',30],['visitors','visitorCount',100000]].forEach(function(item){
          if(!params.has(item[0])) return;
          var value=Number(params.get(item[0]));
          var input=document.getElementById(item[1]);
          var minimum=item[0]==='days' ? 1 : 0;
          if(Number.isFinite(value) && value >= minimum && value <= item[2]){
            stockPlanState[item[0]]=value;
            if(input) input.value=String(value);
            found=true;
          }
        });
        stockPlanActive=found;
      }
      ${hasStockOffers ? `
      var offers=document.querySelector('.stock-offers');
      var litres=document.getElementById('nursery-litres');
      ${hasOrderEstimate ? `// Share only the immediate same-tab comparison; keep stock out of URLs.
      document.addEventListener('click',function(event){
        var link=event.target.closest('a[data-stock-plan]');
        if(!link || link.pathname!=='/pages/emergency-food-office.html' || event.defaultPrevented ||
          event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
        var field=document.querySelector('[data-procurement="food"] [data-stock]');
        try{
          sessionStorage.removeItem('meal-transfer');
          if(field && field.validity.valid && field.valueAsNumber>0 && Number.isSafeInteger(field.valueAsNumber)){
            sessionStorage.setItem('meal-transfer',JSON.stringify({stock:field.valueAsNumber,target:link.pathname+link.search,time:Date.now()}));
          }
        }catch(e){}
      });
      ` : ''}${hasMealSummary ? `var availableMeals=document.getElementById('availableMeals');
      var gapLabel=document.getElementById('mealGap');
      try{
        var transfer=JSON.parse(sessionStorage.getItem('meal-transfer'));
        sessionStorage.removeItem('meal-transfer');
        if(transfer && transfer.target===location.pathname+location.search &&
           Date.now()-transfer.time>=0 && Date.now()-transfer.time<30000 &&
           Number.isSafeInteger(transfer.stock) && transfer.stock>0 && transfer.stock<=100000000){
          availableMeals.value=String(transfer.stock);
        }
      }catch(e){}
      availableMeals.addEventListener('input',function(){refreshOffers(stockPlanValues());});
      ` : ''}offers.querySelectorAll('[data-order-staff]').forEach(function(button){
        button.addEventListener('click',function(){
          var staff=document.getElementById('staffCount');
          staff.value=button.dataset.orderStaff;
          staff.dispatchEvent(new Event('input',{bubbles:true}));
        });
      });
      document.querySelectorAll('[data-procurement] [data-stock]').forEach(function(input){
        input.addEventListener('input',function(){refreshOffers(stockPlanValues());});
      });
      offers.querySelectorAll('.water-choice input').forEach(function(choice){
        choice.addEventListener('change',function(){refreshOffers(stockPlanValues());});
      });
      function refreshOffers(plan){
        var caption=offers.querySelector('[data-offer-plan]');
        var sum=offers.querySelector('[data-order-sum]'), total=0;
        var ready=['staffCount','visitorCount','daysCount'].every(function(id){
          var field=document.getElementById(id);
          return field && field.validity.valid && Number.isSafeInteger(field.valueAsNumber);
        });
        offers.querySelectorAll('[data-order-staff]').forEach(function(button){
          button.setAttribute('aria-pressed',String(ready && Number(button.dataset.orderStaff)===plan.staff));
        });
        if(caption) caption.textContent=ready ? '職員'+plan.staff+'人＋来客'+plan.visitors+'人・'+plan.days+'日分の目安（'+(currentPageSlug()==='emergency-food-office'?'':'水'+plan.water+'L・')+'食料'+plan.food+'食）' : '人数と日数をご確認ください';
        ${hasMealSummary ? 'var mealOptions=[];\n        ' : ''}offers.querySelectorAll('[data-offer-total]').forEach(function(out){
          var row=out.closest('article'),link=row.querySelector('a');
          var amount=caption ? plan[row.dataset.offerKind] : litres.valueAsNumber;
          var valid=caption ? ready && Number.isSafeInteger(amount) : litres.validity.valid && Number.isFinite(amount);
          var stock=${hasMealSummary ? "availableMeals" : `sum && document.querySelector('[data-procurement="'+row.dataset.offerKind+'"] [data-stock]')`};
          var estimate=procurementEstimate(amount,stock ? stock.value : 0,row.dataset.size,link.dataset.productPrice,row.dataset.offerKind==='food');
          ${hasMealSummary ? 'mealOptions.push({row:row,estimate:estimate});\n          ' : ''}var choice=row.querySelector('.water-choice input');
          var included=!choice || choice.checked;
          if(included && (!valid || estimate.cost===null)) total=NaN;
          else if(included) total+=estimate.cost;
          link.hidden=estimate.missing===0 || (caption ? !valid || estimate.cost===null : !litres.validity.valid);
          ${hasOrderEstimate ? `var shortcut=document.querySelector('[data-order-jump="'+row.dataset.offerKind+'"]');
          if(shortcut) row.id='example-'+row.dataset.offerKind+(choice && choice.value==='1' ? '-1' : '');
          if(shortcut && included){
            shortcut.setAttribute('href','#'+row.id);
            shortcut.setAttribute('aria-label',row.querySelector('h3').textContent+'の購入例 '+estimate.packages+row.dataset.packLabel+' '+yen(estimate.cost)+' 送料別');
            shortcut.hidden=link.hidden;
            shortcut.textContent=link.hidden ? '' : estimate.packages+row.dataset.packLabel+'\\n'+yen(estimate.cost)+'\\n送料別・詳細へ';
          }
          ` : ''}out.textContent=!valid || estimate.cost===null ? (litres && !litres.value && !litres.validity.badInput ? '' : '入力値を確認してください') :
            estimate.missing===0 ? '追加購入なし' : '購入目安 '+estimate.packages+(row.dataset.packLabel || '点')+' ／ 約'+yen(estimate.cost)+
            (caption && row.dataset.offerKind==='food' ? '（計'+estimate.packages*row.dataset.size+'食、余り'+(estimate.packages*row.dataset.size-estimate.missing)+'食）' : '');
        });
        ${hasMealSummary ? `var note=offers.querySelector('[data-meal-summary]');
        // Input blur also triggers change. Keep the pressed link alive until click.
        var gap=mealOptions[0].estimate.missing;
        gapLabel.textContent=!ready || gap===null ? '人数・日数と在庫の食数をご確認ください。' :
          gap===0 ? '買い足しの目安：0食' : '買い足しの目安：'+gap+'食';
        var mealKey=ready ? String(gap) : 'invalid';
        if(note.dataset.mealKey===mealKey) return;
        note.dataset.mealKey=mealKey;
        note.replaceChildren();
        note.hidden=!ready || !plan.food || mealOptions.length<2 || mealOptions.some(function(o){return !o.estimate.cost;});
        if(!note.hidden){
          var minimum=Math.min.apply(null,mealOptions.map(function(o){return o.estimate.cost;}));
          var lowest=mealOptions.filter(function(o){return o.estimate.cost===minimum;});
          var heading=document.createElement('strong');
          heading.textContent=(lowest.length===mealOptions.length ? '全候補が同額' : '下の'+mealOptions.length+'候補で総額が最も低い例')+'：'+yen(minimum)+'（送料別）';
          note.appendChild(heading);
          lowest.forEach(function(option){
            var row=option.row, packs=option.estimate.packages;
            var target=document.createElement('a');
            target.href='#'+row.id;
            target.textContent=row.dataset.size+'食入り × '+packs+'セット（余り'+(packs*row.dataset.size-gap)+'食）'+(lowest.length>1?' 候補'+(mealOptions.indexOf(option)+1):'')+'を見る';
            note.appendChild(target);
          });
        }
        ` : ''}if(sum) sum.textContent=Number.isSafeInteger(total) ? '水と食料の概算合計 '+yen(total)+'（送料別）' : '人数・日数・在庫を確認してください';
      }
      if(litres) litres.addEventListener('input',function(){refreshOffers(stockPlanValues());});
      document.querySelectorAll('#nursery-children,#nursery-servings,#nursery-litres').forEach(function(input){
        input.addEventListener('change',function(){
          if(input===litres ? input.validity.valid && input.value!=='' : document.getElementById('nursery-meal-total').dataset.state==='valid')
            trackEvent('nursery_plan_use',{plan_type:input===litres?'water':'meals'});
        });
      });
      if('IntersectionObserver' in window){
        var offerSeen=false;
        var seen=new IntersectionObserver(function(entries){
          entries.forEach(function(entry){
            if(entry.intersectionRatio<0.5 || document.visibilityState!=='visible') return;
            seen.unobserve(entry.target);
            if(entry.target.closest('.stock-offers')){
              if(offerSeen) return;
              offerSeen=true;
            }
            trackEvent(entry.target.closest('.stock-offers') ? 'stock_offer_view' : 'stock_table_view',{});
          });
        },{threshold:0.5});
        offers.querySelectorAll('article').forEach(function(row){seen.observe(row);});
        var heading=document.querySelector('#comparison h2');if(heading) seen.observe(heading);
      }\n      ` : ''}function updateEstimate(){
        var plan=stockPlanValues();
        ${hasStockOffers ? 'refreshOffers(plan);\n        ' : ''}var water=document.getElementById('waterEstimate');
        var food=document.getElementById('foodEstimate');
        var toilet=document.getElementById('toiletEstimate');
        var blanket=document.getElementById('blanketEstimate');
        if(water) water.textContent=plan.water.toLocaleString('ja-JP')+'L';
        if(food) food.textContent=plan.food.toLocaleString('ja-JP')+'食';
        if(toilet) toilet.textContent=plan.toilet.toLocaleString('ja-JP')+'回分';
        if(blanket) blanket.textContent=plan.blankets.toLocaleString('ja-JP')+'枚';
        var toiletLabel=document.getElementById('toiletPlanLabel');
        var waterFoodLabel=document.getElementById('waterFoodPlanLabel');
        var foodLabel=document.getElementById('foodPlanLabel');
        var officeLabel=document.getElementById('officePlanLabel');
        if(toiletLabel) toiletLabel.textContent=plan.toilet.toLocaleString('ja-JP')+'回分を比較';
        if(foodLabel) foodLabel.textContent=plan.food.toLocaleString('ja-JP')+'食分の候補を比較';
        if(waterFoodLabel) waterFoodLabel.textContent=plan.people.toLocaleString('ja-JP')+'人・'+plan.days.toLocaleString('ja-JP')+'日分を比較';
        if(officeLabel) officeLabel.textContent=plan.people.toLocaleString('ja-JP')+'人分の備蓄を見る';
        document.querySelectorAll('[data-stock-plan][data-plan-path]').forEach(function(link){
          var target=new URL(link.dataset.planPath,window.location.origin);
          target.searchParams.set('staff',String(plan.staff));
          target.searchParams.set('days',String(plan.days));
          target.searchParams.set('visitors',String(plan.visitors));
          target.hash=target.hash || 'comparison';
          link.href=target.toString();
        });
        document.querySelectorAll('[data-paid-kit-offer][data-plan-path]').forEach(function(link){
          var target=new URL(link.dataset.planPath,window.location.origin);
          if(plan.active){
            target.searchParams.set('staff',String(plan.staff));
            target.searchParams.set('days',String(plan.days));
            target.searchParams.set('visitors',String(plan.visitors));
          }
          link.href=target.toString();
        });
        var summary=document.getElementById('planSummary');
        var summaryText=document.getElementById('planSummaryText');
        if(summary && summaryText && stockPlanActive){
          summary.hidden=false;
          summaryText.textContent=plan.people.toLocaleString('ja-JP')+'人 × '+plan.days.toLocaleString('ja-JP')+'日：水 '+plan.water.toLocaleString('ja-JP')+'L、食料 '+plan.food.toLocaleString('ja-JP')+'食、簡易トイレ '+plan.toilet.toLocaleString('ja-JP')+'回分';
        }
        updateProductFit(plan);
        updateProcurement(plan);
      }
      ${procurementEstimate.toString()}
      function updateProcurement(plan){
        var rows=document.querySelectorAll('[data-procurement]');
        if(!rows.length) return;
        var total=0, complete=true, counted=0;
        rows.forEach(function(row){
          var kind=row.dataset.procurement;
          var result=procurementEstimate(plan[kind],row.querySelector('[data-stock]').value,row.querySelector('[data-pack]').value,row.querySelector('[data-price]').value,kind!=='water');
          var unit=row.dataset.unit;
          row.querySelector('[data-required]').textContent=plan[kind].toLocaleString('ja-JP')+unit;
          row.querySelector('[data-missing]').textContent=result.missing===null ? '要確認' : result.missing.toLocaleString('ja-JP')+unit;
          row.querySelector('[data-packages]').textContent=result.packages===null ? '内容量を入力' : result.packages.toLocaleString('ja-JP')+'点';
          row.querySelector('[data-cost]').textContent=result.cost===null ? '価格を確認' : yen(result.cost);
          row.querySelector('[data-procurement-note]').textContent=result.error || (result.missing===0 ? '入力した在庫で計算上の目安に達しています。状態・使用期限は別に確認してください。' : '購入数量は販売単位ごとに切り上げています。');
          row.querySelectorAll('[data-procurement-candidate] a').forEach(function(link){link.hidden=result.missing===null || result.missing===0;});
          row.querySelectorAll('[data-candidate-summary]').forEach(function(summary){
            summary.textContent=result.missing===0 ? '入力した在庫では、計算上の追加購入は不要です。' : result.cost===null ? '購入個数と概算額は入力値を確認してください。' : '購入目安 '+result.packages.toLocaleString('ja-JP')+'点 / 概算 '+yen(result.cost)+'（送料別）';
          });
          // A preview never fills the buyer's inputs or enters the budget total.
          var choice=row.querySelector('[data-procurement-select]');
          if(choice && !choice.value && !choice.dataset.edited){
            var panel=row.querySelector('[data-procurement-candidate]');
            var first=choice.options[1];
            if(panel && first && first.value===panel.dataset.procurementCandidate){
              var sample=procurementEstimate(plan[kind],row.querySelector('[data-stock]').value,first.dataset.candidatePack,first.dataset.candidatePrice,kind!=='water');
              panel.hidden=sample.cost===null || !sample.missing;
              if(!panel.hidden) panel.querySelector('[data-candidate-summary]').textContent='購入例 '+sample.packages.toLocaleString('ja-JP')+'点 / 概算 '+yen(sample.cost)+'（送料別・合計には未算入）';
            }
          }
          if(result.cost===null) complete=false;
          else {total+=result.cost;counted++;}
        });
        document.getElementById('procurementTotal').textContent=complete ? '4品目の概算合計（送料別）：'+yen(total) : counted ? '計算できた'+counted+'品目の小計（送料別）：'+yen(total)+'。未入力の品目は含みません。' : '内容量と税込価格を入力すると、概算予算を計算できます。';
      }
      document.querySelectorAll('[data-procurement] input').forEach(function(input){
        input.addEventListener('input',function(){
          var row=input.closest('[data-procurement]');
          if(input.matches('[data-pack],[data-price]')){
            var choice=row.querySelector('[data-procurement-select]');
            if(choice){choice.value='';choice.dataset.edited='1';}
            row.querySelectorAll('[data-procurement-candidate]').forEach(function(panel){panel.hidden=true;});
          }
          updateProcurement(stockPlanValues());
        });
        input.addEventListener('change',function(){
          updateProcurement(stockPlanValues());
          trackEvent('quantity_calculator_use',{calculator_type:'procurement',product_category:input.closest('[data-procurement]').dataset.procurement});
        });
      });
      document.querySelectorAll('[data-procurement-select]').forEach(function(choice){
        choice.addEventListener('change',function(){
          var row=choice.closest('[data-procurement]');
          var option=choice.selectedOptions[0];
          choice.dataset.edited='1';
          var selected=option && option.dataset.candidatePack && option.dataset.candidatePrice;
          row.querySelector('[data-pack]').value=selected ? option.dataset.candidatePack : '';
          row.querySelector('[data-price]').value=selected ? option.dataset.candidatePrice : '';
          row.querySelectorAll('[data-procurement-candidate]').forEach(function(panel){panel.hidden=!selected || panel.dataset.procurementCandidate!==choice.value;});
          updateProcurement(stockPlanValues());
          if(selected) trackEvent('quantity_calculator_use',{calculator_type:'procurement_candidate',product_category:row.dataset.procurement,product_id:choice.value});
        });
      });
      setPlanInputsFromUrl();
      ['staffCount','daysCount','visitorCount'].forEach(function(id){ var el=document.getElementById(id); if(el) el.addEventListener('input', updateEstimate); });
      updateEstimate();
      function updatePowerEstimate(){
        var watts=Number(document.getElementById('powerWatts')?.value || 0);
        var hours=Number(document.getElementById('powerHours')?.value || 0);
        var margin=Number(document.getElementById('powerMargin')?.value || 0);
        var output=document.getElementById('powerEstimate');
        if(!output) return;
        var valid=['powerWatts','powerHours','powerMargin'].every(function(id){ var input=document.getElementById(id); return input && input.value.trim()!=='' && input.validity.valid && Number.isFinite(Number(input.value)); });
        if(!valid){
          output.textContent='入力値を確認してください';
          updateProductFit({ active:true, requiredWh:0, watts:0, people:0, days:0 });
          var status=document.getElementById('powerMatchStatus');
          if(status) status.textContent='消費電力は1～100,000W、使用時間は0.5～168時間、余裕分は0～100%で入力してください。';
          return;
        }
        var wh=Math.ceil((watts*hours*(1+margin/100))/100)*100;
        output.textContent=wh.toLocaleString('ja-JP')+'Wh以上';
        updateProductFit({ active:watts>0 && hours>0, requiredWh:wh, watts:watts, people:0, days:0 });
      }
      var powerTracked=false;
      ['powerWatts','powerHours','powerMargin'].forEach(function(id){
        var el=document.getElementById(id);
        if(!el) return;
        el.addEventListener('input',updatePowerEstimate);
        el.addEventListener('change',function(){
          if(powerTracked) return;
          powerTracked=true;
          trackEvent('power_calculator_use',{ watts:Number(document.getElementById('powerWatts')?.value || 0),hours:Number(document.getElementById('powerHours')?.value || 0) });
        });
      });
      updatePowerEstimate();
      if(stockPlanActive){
        var initialPlan=stockPlanValues();
        trackEvent('stock_plan_view',{ people_count:initialPlan.people,days_count:initialPlan.days,water_liters:initialPlan.water,food_servings:initialPlan.food,toilet_uses:initialPlan.toilet });
      }
      var paidKitPage=document.querySelector('[data-paid-kit-page]');
      if(paidKitPage){
        var paidPlan=stockPlanValues();
        trackEvent('paid_kit_offer_view',{
          product_name:cleanText(paidKitPage.dataset.productName),
          value:Number(paidKitPage.dataset.productPrice || 0),
          currency:'JPY',
          stock_plan_active:paidPlan.active ? 'true' : 'false',
          stock_plan_people:paidPlan.people,
          stock_plan_days:paidPlan.days
        });
        var paidKitQualifiedKey='paid_kit_qualified_view:'+location.pathname;
        var paidKitAlreadyQualified=false;
        try{ paidKitAlreadyQualified=sessionStorage.getItem(paidKitQualifiedKey)==='1'; }catch(error){}
        var paidKitEngagement={ activeSeconds:0, elapsed:false, screens:false, conditions:false, tracked:paidKitAlreadyQualified };
        function trackQualifiedPaidKitView(){
          if(paidKitEngagement.tracked || !paidKitEngagement.elapsed || !paidKitEngagement.conditions) return;
          if(!paidPlan.active && !paidKitEngagement.screens) return;
          paidKitEngagement.tracked=true;
          try{ sessionStorage.setItem(paidKitQualifiedKey,'1'); }catch(error){}
          trackEvent('paid_kit_qualified_view',{
            product_name:cleanText(paidKitPage.dataset.productName),
            value:Number(paidKitPage.dataset.productPrice || 0),
            currency:'JPY',
            qualification_basis:paidPlan.active ? 'stock_plan_and_conditions' : 'product_review_and_conditions',
            stock_plan_people:paidPlan.people,
            stock_plan_days:paidPlan.days
          });
        }
        function markPaidKitSection(id){
          if(id==='paid-kit-screens') paidKitEngagement.screens=true;
          if(id==='paid-kit-conditions') paidKitEngagement.conditions=true;
          trackQualifiedPaidKitView();
        }
        function checkPaidKitSections(){
          document.querySelectorAll('[data-paid-kit-section]').forEach(function(el){
            var rect=el.getBoundingClientRect();
            if(rect.bottom >= window.innerHeight*0.25 && rect.top <= window.innerHeight*0.75) markPaidKitSection(el.dataset.paidKitSection);
          });
        }
        var paidKitActiveTimer=window.setInterval(function(){
          if(document.visibilityState!=='visible') return;
          checkPaidKitSections();
          paidKitEngagement.activeSeconds+=1;
          if(paidKitEngagement.activeSeconds < 20) return;
          paidKitEngagement.elapsed=true;
          window.clearInterval(paidKitActiveTimer);
          trackQualifiedPaidKitView();
        },1000);
        window.addEventListener('scroll',checkPaidKitSections,{ passive:true });
        window.addEventListener('resize',checkPaidKitSections);
        checkPaidKitSections();
      }
      var quantityTracked=false;
      ['staffCount','daysCount','visitorCount'].forEach(function(id){
        var el=document.getElementById(id);
        if(el) el.addEventListener('change', function(){
          stockPlanActive=true;
          updateEstimate();
          if(quantityTracked) return;
          quantityTracked=true;
          trackEvent('quantity_calculator_use', {
            staff_count: document.getElementById('staffCount')?.value || '',
            days_count: document.getElementById('daysCount')?.value || '',
            visitor_count: document.getElementById('visitorCount')?.value || ''
          });
        });
      });
      var stockpileTool=document.querySelector('[data-stockpile-tool]');
      if(stockpileTool){
        var stockpileTracked=false;
        var stockpileChecks=Array.prototype.slice.call(stockpileTool.querySelectorAll('[data-stockpile-check]'));
        var stockpileCount=document.getElementById('stockpileCheckedCount');
        var stockpileTotal=document.getElementById('stockpileTotalCount');
        function updateStockpileProgress(){
          var activeChecks=stockpileChecks.filter(function(input){
            var panel=input.closest('[data-facility-panel]');
            return !panel || !panel.hidden;
          });
          var checked=activeChecks.filter(function(input){ return input.checked; }).length;
          if(stockpileCount) stockpileCount.textContent=String(checked);
          if(stockpileTotal) stockpileTotal.textContent=String(activeChecks.length);
          stockpileChecks.forEach(function(input){
            var state=input.closest('.checklist-row')?.querySelector('.check-state');
            if(state) state.textContent=input.checked ? '確認済み' : '未確認';
          });
          return checked;
        }
        stockpileChecks.forEach(function(input){
          input.addEventListener('change',function(){
            var checked=updateStockpileProgress();
            if(stockpileTracked) return;
            stockpileTracked=true;
            trackEvent('stockpile_check_use',{
              checked_items:checked,
              total_items:stockpileChecks.length,
              facility_type:document.getElementById('facilityType')?.value || 'office'
            });
          });
        });
        var facilityType=document.getElementById('facilityType');
        function showFacilityPanel(){
          var selected=facilityType ? facilityType.value : 'office';
          stockpileTool.querySelectorAll('[data-facility-panel]').forEach(function(panel){
            panel.hidden=panel.dataset.facilityPanel!==selected;
          });
          updateStockpileProgress();
        }
        if(facilityType){
          facilityType.addEventListener('change',function(){
            showFacilityPanel();
            trackEvent('stockpile_facility_select',{ facility_type:facilityType.value });
          });
        }
        var printChecklist=stockpileTool.querySelector('[data-print-checklist]');
        if(printChecklist){
          printChecklist.addEventListener('click',function(){
            trackEvent('stockpile_print',{ checked_items:updateStockpileProgress(), facility_type:facilityType?.value || 'office' });
            window.print();
          });
        }
        var downloadChecklist=stockpileTool.querySelector('[data-download-checklist]');
        if(downloadChecklist){
          downloadChecklist.addEventListener('click',function(){
            trackEvent('stockpile_csv_download',{ checked_items:updateStockpileProgress(), facility_type:facilityType?.value || 'office' });
          });
        }
        showFacilityPanel();
        updateStockpileProgress();
      }
      var search=document.getElementById('siteSearch');
      var searchTimer=null;
      function filterCards(value){
        var term=String(value || '').trim().toLowerCase();
        document.querySelectorAll('[data-search-card]').forEach(function(card){
          card.style.display = !term || card.textContent.toLowerCase().indexOf(term) !== -1 ? '' : 'none';
        });
      }
      if(search){
        search.addEventListener('input', function(){
          filterCards(search.value);
          clearTimeout(searchTimer);
          var term=search.value.trim();
          if(term.length >= 2){
            searchTimer=setTimeout(function(){ trackEvent('site_search', { search_term: term }); }, 700);
          }
        });
        var initialTerm='';
        try { initialTerm = new URLSearchParams(window.location.search).get('q') || ''; } catch(e) {}
        if(initialTerm){ search.value=initialTerm; filterCards(initialTerm); }
      }
      var listedProducts=[];
      var listedProductIds={};
      document.querySelectorAll('a[href*="hb.afl.rakuten.co.jp"][data-product-name]').forEach(function(anchor){
        var params=productParams(anchor);
        var key=params.product_id || params.product_name;
        if(!key || listedProductIds[key]) return;
        listedProductIds[key]=true;
        listedProducts.push(ecommerceItem(params));
      });
      if(listedProducts.length){
        trackEvent('view_item_list', {
          currency: 'JPY',
          item_list_name: document.title,
          items: listedProducts.slice(0, 20)
        });
      }
      document.querySelectorAll('[data-copy-url]').forEach(function(btn){
        btn.addEventListener('click', function(){
          var url=btn.getAttribute('data-copy-url');
          var original=btn.textContent;
          function done(){
            btn.classList.add('copied');
            btn.textContent='コピーしました';
            trackEvent('share_click', { share_method: 'copy', destination: url });
            setTimeout(function(){ btn.classList.remove('copied'); btn.textContent=original; }, 1800);
          }
          function fallback(){
            var field=document.createElement('textarea');
            field.value=url;
            field.setAttribute('readonly','');
            field.style.position='fixed';
            field.style.opacity='0';
            document.body.appendChild(field);
            field.select();
            var copied=false;
            try { copied=document.execCommand('copy'); } catch(e) {}
            document.body.removeChild(field);
            if(copied){ done(); return; }
            window.prompt('このページのURLをコピーできます', url);
          }
          if(navigator.clipboard && navigator.clipboard.writeText){
            navigator.clipboard.writeText(url).then(done).catch(fallback);
          } else {
            fallback();
          }
        });
      });
      document.addEventListener('click', function(event){
        var anchor=event.target.closest && event.target.closest('a');
        if(!anchor || !anchor.href) return;
        var url=anchor.href;
        if(anchor.dataset && anchor.dataset.stockPlan){
          var plan=stockPlanValues();
          trackEvent('stock_plan_compare_click',{ plan_type:anchor.dataset.stockPlan,people_count:plan.people,days_count:plan.days,water_liters:plan.water,food_servings:plan.food,toilet_uses:plan.toilet,destination:url });
          return;
        }
        if(anchor.dataset && anchor.dataset.paidKitCheckout){
          var checkoutPlan=stockPlanValues();
          trackEvent('paid_kit_checkout_click',{
            product_name:cleanText(anchor.dataset.productName),
            value:Number(anchor.dataset.productPrice || 0),
            currency:'JPY',
            link_text:anchorText(anchor),
            destination:url,
            stock_plan_active:checkoutPlan.active ? 'true' : 'false',
            stock_plan_people:checkoutPlan.people,
            stock_plan_days:checkoutPlan.days
          });
          return;
        }
        if(anchor.dataset && anchor.dataset.paidKitOffer){
          var offerPlan=stockPlanValues();
          var offerTarget=new URL(url,window.location.origin);
          if(offerPlan.active){
            offerTarget.searchParams.set('staff',String(offerPlan.staff));
            offerTarget.searchParams.set('days',String(offerPlan.days));
            offerTarget.searchParams.set('visitors',String(offerPlan.visitors));
            anchor.href=offerTarget.toString();
          }
          trackEvent('paid_kit_offer_click',{
            link_text:anchorText(anchor),
            destination:offerTarget.toString(),
            stock_plan_active:offerPlan.active ? 'true' : 'false',
            stock_plan_people:offerPlan.people,
            stock_plan_days:offerPlan.days
          });
          return;
        }
        if(anchor.dataset && anchor.dataset.share){
          trackEvent('share_click', { share_method: anchor.dataset.share, destination: url });
          return;
        }
        if(anchor.closest('.hero-actions,.hero-subroutes')){
          trackEvent('hero_path_select', {
            link_text: anchorText(anchor),
            destination: url,
            page_section: anchor.closest('.hero-subroutes') ? 'disaster_subroute' : 'primary_action'
          });
          return;
        }
        ${hasAmazonLinks ? `if(anchor.dataset && anchor.dataset.affiliateMerchant === 'amazon'){
          var amazonParams = (${amazonClickParams.toString()})(anchor);
          if(amazonParams){
            trackEvent('select_item', {item_list_name:amazonParams.cta_location,items:[{item_id:amazonParams.product_id,item_name:amazonParams.product_name,affiliation:'Amazon.co.jp'}]});
            trackEvent('amazon_click', amazonParams);
          }
          return;
        }
        ` : ''}if(url.indexOf('hb.afl.rakuten.co.jp') !== -1){
          var params = productParams(anchor);
          trackEvent('select_item', {
            currency: 'JPY',
            item_list_name: params.cta_location,
            items: [ecommerceItem(params)]
          });
          trackEvent('rakuten_click', params);
          return;
        }
        if(url.indexOf('/topics/') !== -1){
          trackEvent('disaster_chip_click', { link_text: anchorText(anchor), destination: url });
          return;
        }
        if(url.indexOf('/pages/') !== -1){
          trackEvent('compare_page_click', { link_text: anchorText(anchor), destination: url });
          return;
        }
        if(url.indexOf('#categories') !== -1){
          trackEvent('category_click', { link_text: anchorText(anchor), destination: url });
        }
      });
    })();
  </script>`;
}

function productTrackingAttrs(product, category = '', position = '') {
  return `data-product-id="${esc(product.itemCode || displayTitle(product))}" data-product-name="${esc(displayTitle(product))}" data-product-price="${esc(product.price || '')}" data-product-category="${esc(category)}" data-product-position="${esc(position)}" data-variable-price="${hasVariablePrice(product) ? 'true' : 'false'}"`;
}

function displayPrice(product) {
  const price = yen(product.price);
  return hasVariablePrice(product)
    ? `${price}〜（選択肢で変動）`
    : price;
}

function productJsonLd(products) {
  const graph = products
    .filter((product) => product.name && product.url && !hasVariablePrice(product))
    .slice(0, 12)
    .map((product) => ({
    '@type': 'Product',
    name: displayTitle(product),
    description: `${displayTitle(product)}。${extractSpec(product)}。価格、在庫、仕様は販売ページで最新情報を確認してください。`,
    image: product.image || undefined,
    offers: {
      '@type': 'Offer',
      priceCurrency: 'JPY',
      price: product.price || undefined,
      url: product.url,
      availability: product.availability === 0 ? undefined : 'https://schema.org/InStock'
    },
    aggregateRating: product.reviewCount ? {
      '@type': 'AggregateRating',
      ratingValue: product.reviewAverage,
      reviewCount: product.reviewCount
    } : undefined
  }));
  return graph.length ? jsonLd({ '@context': 'https://schema.org', '@graph': graph }) : '';
}

function jsonLd(data) {
  return `<script type="application/ld+json">${JSON.stringify(data)}</script>`;
}

function breadcrumbJsonLd(items) {
  const list = [{ name: 'ホーム', url: `${siteUrl}/` }, ...items].map((item, index) => ({
    '@type': 'ListItem',
    position: index + 1,
    name: item.name,
    item: item.url
  }));
  return jsonLd({ '@context': 'https://schema.org', '@type': 'BreadcrumbList', itemListElement: list });
}

function faqJsonLd(faq) {
  if (!faq || !faq.length) return '';
  return jsonLd({
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: faq.map(([q, a]) => ({
      '@type': 'Question',
      name: q,
      acceptedAnswer: { '@type': 'Answer', text: a }
    }))
  });
}

function faqItems(note) {
  const common = [
    ['会社の防災備蓄は何日分必要ですか？', 'まず3日分を出発点にします。水は1人1日3L、食料は1人1日3食、簡易トイレは1人1日5回を目安に人数分を確認し、地域や施設条件に応じて日数を増やします。'],
    ['事業所の簡易トイレは何回分必要ですか？', '目安として1人1日5回で計算します。従業員、来客、利用者がいる場合は上乗せして考えます。'],
    ['台風対策と地震対策で備えるものは違いますか？', '共通する備蓄もありますが、台風では停電や交通停止、地震では断水や帰宅困難者対策を特に確認します。']
  ];
  const merged = [...(note.faq || []), ...common];
  const seen = new Set();
  return merged.filter(([q]) => {
    const key = /簡易トイレ.*回/.test(q)
      ? 'toilet-count'
      : /防災備蓄.*何日分/.test(q)
        ? 'stock-days'
        : /台風.*地震/.test(q)
          ? 'disaster-difference'
          : q;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, 5);
}

function itemListJsonLd(products, canonical) {
  const items = products.filter((product) => product.name && product.url).slice(0, 12).map((product, index) => ({
    '@type': 'ListItem',
    position: index + 1,
    url: product.url,
    name: displayTitle(product)
  }));
  if (!items.length) return '';
  return jsonLd({
    '@context': 'https://schema.org',
    '@type': 'ItemList',
    name: '比較候補',
    url: canonical,
    itemListElement: items
  });
}

function websiteJsonLd() {
  return jsonLd({
    '@context': 'https://schema.org',
    '@type': 'WebSite',
    name: '事業所防災ナビ',
    url: `${siteUrl}/`,
    inLanguage: 'ja',
    potentialAction: {
      '@type': 'SearchAction',
      target: `${siteUrl}/?q={search_term_string}#categories`,
      'query-input': 'required name=search_term_string'
    }
  });
}

function structuredData(...items) {
  return items.filter(Boolean).join('');
}

function productFitAttrs(product, note = {}) {
  const facts = productDecisionFacts(product);
  const tier = candidateTier(product, { slug: note.slug || '' });
  return [
    'data-product-fit="true"',
    `data-product-key="${esc(product.itemCode || product.url || rawTitle(product))}"`,
    `data-fit-tier="${esc(tier)}"`,
    `data-toilet-uses="${esc(facts.toiletUses || '')}"`,
    `data-toilet-purchase-eligible="${isToiletPurchaseCandidate(product)}"`,
    `data-people-capacity="${esc(facts.peopleCapacity || '')}"`,
    `data-stock-days="${esc(facts.stockDays || '')}"`,
    `data-power-wh="${esc(facts.powerWh || '')}"`,
    `data-output-w="${esc(facts.outputW || '')}"`,
    `data-unit-price="${esc(product.price || '')}"`,
    ...(note.slug === 'hoikuen-bousai' ? [`data-nursery-purpose="${nurseryPurpose(product)}"`] : []),
    ...(note.slug === 'restaurant-dansui' ? [`data-restaurant-purpose="${restaurantPurpose(product)}"`] : [])
  ].join(' ');
}

function fitTierLabel(product, note = {}) {
  if (['water-food-stock', 'emergency-food-office'].includes(note.slug) && !comparisonUnit(product).quantity) return '販売単位・単価を販売ページで要確認';
  if (note.slug === 'hoikuen-bousai' && product.productType === 'food') return isSupplementalCandy(product) ? '補助食品・のど詰まりに注意' : '対象年齢・食べ方は要確認';
  if (note.slug === 'hoikuen-bousai' && product.productType === 'disaster-set') return '園児用・職員用の内容を確認';
  if (note.slug === 'toilet-office' && productDecisionFacts(product).toiletSupplyType === 'contents-unclear') return '同梱品を販売ページで要確認';
  const tier = candidateTier(product, { slug: note.slug || '' });
  if (tier === 'preferred') return '条件が読み取りやすい候補';
  if (tier === 'supplementary') return '単品補充・組み合わせ候補';
  return '仕様を販売ページで要確認';
}

function recommendationClass(product, note = {}) {
  if (note.slug === 'restaurant-dansui') return restaurantGroups([product])[0].label;
  if (note.slug === 'hoikuen-bousai') {
    if (isSupplementalCandy(product)) return '補助食品（食事用とは別）';
    if (product.productType === 'food') return '食料（年齢・原材料を確認）';
    if (product.productType === 'water') return '保存水（用途を確認）';
    if (product.productType === 'disaster-set') return '持出しセット（内容・重さを確認）';
  }
  if (note.slug === 'toilet-office') {
    const supply = productDecisionFacts(product).toiletSupplyType;
    if (supply === 'complete-kit') return '凝固剤・袋のセット';
    if (supply === 'coagulant-only') return '凝固剤の補充';
    if (supply === 'bag-only') return '袋の補充';
    return '同梱品を要確認';
  }
  if (note.slug !== 'office-bichiku') return fitTierLabel(product, note);
  const type = product.productType || recommendedType(product, note);
  const people = Number(productDecisionFacts(product).peopleCapacity || 0);
  if (type === 'disaster-set') {
    if (people > 2) return '複数人用の備蓄セット';
    if (people > 0) return '従業員ごとの配布セット';
    return '配布・共有方法を要確認';
  }
  if (type === 'water' || type === 'food') return '水・食料の共有備蓄';
  return '不足品の補充';
}

function comparisonRows(products, note) {
  if (!products.length) {
    return `<tr><td colspan="10"><strong>条件に合う候補を確認中です。</strong><br>人数、用途、保管場所、必要回数を先に確認し、関連する備蓄品もあわせて見てください。</td></tr>`;
  }
  return products.map((product, index) => `<tr ${productFitAttrs(product, note)}>
    <td class="table-product">${esc(displayTitle(product, 46))}</td>
    <td>${esc(product.relatedCandidate ? '関連候補' : recommendationClass(product, note))}</td>
    <td>${esc(displayPrice(product))}${amazonOfferFor(product, note.slug, amazonConfig) ? '<br><small>楽天市場の価格・レビュー</small>' : ''}${note.slug === 'toilet-office' && isToiletPurchaseCandidate(product) ? `<br><small>1回あたり約${Math.ceil(Number(product.price) / productDecisionFacts(product).toiletUses).toLocaleString('ja-JP')}円（送料除く）</small>` : ''}</td>
    <td>${esc(product.reviewAverage || '-')}</td>
    <td>${esc(product.reviewCount || 0)}</td>
    <td>${esc(storageYears(product))}</td>
    <td>${esc(extractSpec(product))}</td>
    <td>${esc(targetPeople(product, note))}</td>
    <td>${esc(suitedFacility(product, note))}</td>
    <td><strong class="fit-result" data-fit-result>${esc(fitTierLabel(product, note))}</strong><br>${esc(product.relatedCandidate ? `関連候補: ${product.relatedFrom || '関連ページ'}から補完` : cautionForProduct(product, note))}<br><span class="notice">根拠: ${esc(recommendationBasis(product))}</span><br><a class="small-button" href="${esc(product.url)}" target="_blank" rel="nofollow sponsored noopener" ${productTrackingAttrs(product, note.title, index + 1)}>楽天で数量・価格を確認</a>${amazonPurchaseLink(product, note, 'comparison_table')}</td>
  </tr>`).join('');
}

function quickPicks(products, note) {
  if (!products.length) return '';
  const clearProducts = products.filter((product) => {
    const tier = candidateTier(product, { slug: note.slug || '' });
    return !(note.slug === 'hoikuen-bousai' && isSupplementalCandy(product)) && !hasAmbiguousToiletQuantity(product) &&
    (tier === 'preferred' || (note.slug === 'office-bichiku' && tier === 'supplementary')) &&
    (note.slug === 'portable-power-kaigo' ? Number(product.price) > 0 && !hasVariablePrice(product) : Number(product.reviewCount || 0) >= 5) &&
    (
      note.slug !== 'toilet-office' ||
      (
        Number(product.price || 0) > 0 &&
        Number(productDecisionFacts(product).toiletUses || 0) > 0 &&
        Number(product.price || 0) / Number(productDecisionFacts(product).toiletUses || 1) <= 1000
      )
    );
  });
  if (!clearProducts.length) return '';
  const quickPool = clearProducts;
  const selected = [];
  const seenTypes = new Set();
  const priorityClasses = note.slug === 'office-bichiku'
    ? ['従業員ごとの配布セット', '水・食料の共有備蓄', '不足品の補充']
    : [];
  for (const category of priorityClasses) {
    const product = quickPool.find((candidate) => recommendationClass(candidate, note) === category);
    if (!product) continue;
    selected.push(product);
    seenTypes.add(category);
  }
  for (const product of quickPool) {
    const type = note.slug === 'office-bichiku'
      ? recommendationClass(product, note)
      : product.productType || recommendedType(product, note);
    if (seenTypes.has(type)) continue;
    selected.push(product);
    seenTypes.add(type);
    if (selected.length === 3) break;
  }
  for (const product of quickPool) {
    if (selected.length === 3) break;
    if (!selected.includes(product)) selected.push(product);
  }
  const ordered = [...selected, ...clearProducts.filter((product) => !selected.includes(product))];
  const visibleCount = Math.min(3, ordered.length);
  const cards = ordered.map((product, index) => `<article class="card product quick-pick-candidate" ${index >= visibleCount ? 'hidden ' : ''}${productFitAttrs(product, note)}>
    ${product.image ? `<img class="product-img" src="${esc(product.image)}" alt="${esc(displayTitle(product))}" loading="lazy">` : ''}
    <div><p class="pill navy">${esc(recommendationClass(product, note))}</p><h2>${esc(displayTitle(product))}</h2>
    <p>${esc(productDecisionSummary(product, note))}</p>
    <p class="price">${esc(displayPrice(product))}</p>${amazonOfferFor(product, note.slug, amazonConfig) ? '<p>楽天市場の価格・レビュー</p>' : ''}<p class="notice">${esc(extractSpec(product))} / レビュー ${esc(product.reviewAverage || '-')}（${esc(product.reviewCount || 0)}件）</p>
    <strong class="fit-result" data-fit-result>${esc(fitTierLabel(product, note))}</strong>${note.slug === 'hoikuen-bousai' ? `
    <p class="notice">${esc(cautionForProduct(product, note))}</p>` : ''}
    <a class="button orange" href="${esc(product.url)}" target="_blank" rel="nofollow sponsored noopener" ${productTrackingAttrs(product, note.title, index + 1)}>楽天で数量・価格を確認する</a>${amazonPurchaseLink(product, note, 'quick_pick')}</div>
  </article>`).join('');
  const eyebrow = note.slug === 'office-bichiku' ? '個人配布・共有・補充' : `先に見る${visibleCount}候補`;
  const heading = note.slug === 'office-bichiku' ? '買い方別に、最初の候補を確認' : note.slug === 'portable-power-kaigo' ? '容量・出力を照合して、価格を確認' : '比較条件が読み取りやすい商品';
  const distribution = note.slug === 'office-bichiku' && !seenTypes.has('従業員ごとの配布セット')
    ? `<p data-distribution-guide>従業員ごとの配布セットを組む場合は、各自に渡す水・食料と共用の備蓄を分けて数えます。<a href="${siteUrl}/pages/office-stockpile-quantity.html#procurement">人数と在庫から買い足す個数・予算を計算する</a></p>`
    : '';
  return `<section class="section quick-picks" ${note.slug === 'portable-power-kaigo' ? 'id="power-candidates"' : ''} aria-labelledby="quick-picks-title"><div class="section-title"><div><p class="eyebrow">${eyebrow}</p><h2 id="quick-picks-title">${heading}</h2></div><p class="notice">価格・仕様は販売ページで最終確認</p></div>${note.slug === 'portable-power-kaigo' ? '<p id="powerMatchStatus" role="status">上の消費電力・使用時間と、商品の容量・出力を照合してください。数値の一致は機器への適合を保証しません。</p>' : ''}${distribution}<div class="product-list">${cards}</div></section>`;
}

function toiletPurchasePlans(products, note) {
  if (note.slug !== 'toilet-office') return '';
  const candidates = products
    .filter(isToiletPurchaseCandidate)
    .map((product) => ({ product, quantity: Number(productDecisionFacts(product).toiletUses || 0), price: Number(product.price) }));
  if (!candidates.length) return `<section class="section" id="purchase-units"><h2>発注前に、同梱品と購入単位を確認</h2><p>10人・3日分は150回分、30人なら450回分、50人なら750回分が目安です。以下の比較表で凝固剤と処理袋の同梱数を確認し、販売ページで必要な購入点数と送料を見積もってください。</p><a class="small-button" href="#comparison">同梱品・回数を比較する</a></section>`;

  const plans = [
    { people: 10, days: 3 },
    { people: 30, days: 3 },
    { people: 50, days: 3 }
  ].map((plan, index) => {
    const requiredUses = plan.people * plan.days * 5;
    const purchase = selectPurchasePlan(requiredUses, candidates);
    if (!purchase) return '';
    const { candidate, packages: boxes, supplied: suppliedUses, cost: totalPrice } = purchase;
    return `<article class="card procurement-card" data-required-uses="${requiredUses}" data-supplied-uses="${suppliedUses}" data-purchase-packages="${boxes}" data-purchase-cost="${totalPrice}" data-purchase-product="${esc(candidate.product.itemCode)}">
      <p class="pill orange">${plan.people}人・${plan.days}日</p>
      <h3>必要目安 ${requiredUses.toLocaleString('ja-JP')}回分</h3>
      ${candidate.product.image ? `<img class="product-img" src="${esc(candidate.product.image)}" alt="${esc(displayTitle(candidate.product))}" width="150" height="150" loading="lazy">` : ''}
      <p>1点あたり${candidate.quantity}回分<br>1点の掲載価格 ${yen(candidate.price)}<br>${esc(candidate.product.shopName || '楽天市場')}</p>
      <p><strong>${esc(displayTitle(candidate.product))}</strong>を${boxes}点で、合計${suppliedUses.toLocaleString('ja-JP')}回分になる組み方です。</p>
      <p class="price">概算 ${yen(totalPrice)}</p>
      ${/受注生産/.test(candidate.product.titleRaw || candidate.product.name || '') ? '<p>受注生産の表記があります。必要日までに届くか、販売店に確認してください。</p>' : ''}
      <p class="notice">送料別の目安です。袋の構成・性能は商品で異なります。送料、購入上限、価格、在庫は販売ページで確認してください。</p>
      <a class="button orange" href="${esc(candidate.product.url)}" target="_blank" rel="nofollow sponsored noopener" ${productTrackingAttrs(candidate.product, `${note.title} ${plan.people}人${plan.days}日`, index + 1)}>${boxes}点分の内容を楽天で確認</a>
    </article>`;
  }).join('');

  return `<section class="section" id="purchase-units">
    <div class="section-title"><div><p class="eyebrow">発注前の数量確認</p><h2>10・30・50人の購入単位を商品に当てはめる</h2></div><p class="notice">1人1日5回、3日分で算出</p></div>
    <p class="lead">凝固剤と処理袋の同梱表記がある掲載商品について、1点だけでなく複数点を買う場合の総額も比べています。送料を含めた最安値や、施設への適合を保証するものではありません。防臭袋の枚数、保管場所も確認してください。</p>
    <div class="grid">${plans}</div>
  </section>`;
}

function webPageJsonLd(title, description, canonical, citationUrls = []) {
  return jsonLd({
    '@context': 'https://schema.org',
    '@type': 'WebPage',
    name: title,
    description,
    url: canonical,
    isPartOf: {
      '@type': 'WebSite',
      name: '事業所防災ナビ',
      url: `${siteUrl}/`
    },
    citation: citationUrls,
    inLanguage: 'ja',
    dateModified: contentUpdatedIso
  });
}

function restaurantComparison(products, note) {
  const groups = restaurantGroups(products);
  const checks = {
    water: '飲用可否、洗浄方法、コック、保管条件を販売元に確認',
    hygiene: '手指用・物品用、アルコールの有無、本体・詰替用を確認',
    toilet: '使用回数と袋・凝固剤の内訳を確認',
    flood: '浸水対策用。飲用の給水容器とは分ける',
    other: '用途と販売単位を確認'
  };
  return `<section class="section" id="comparison">
    <div class="section-title"><h2>給水タンクの容量・個数と断水対策用品を比較</h2></div>
    <h3>給水タンクは10Lと20L、どちらを選ぶ？</h3>
    <p>水だけの重さは10Lで約10kg、15Lで約15kg、20Lで約20kgです。容器の重さも加わるため、運ぶ人、距離、階段、置き場所を確認してください。大容量ほど運搬しやすいとは限りません。</p>
    <p>「15Lの2個組」と「合計15L」は別です。1個あたりの容量と販売個数を分け、飲用可否や洗浄方法も確認してください。給水タンクは保存水そのものではありません。</p>
    <p class="notice">水の重さは1Lあたり約1kgの概算です。選択式の商品は、選んだ容量・個数により価格が異なる場合があります。個数・送料・在庫・仕様も販売ページで確認してください。</p>
    <p class="notice">確認資料: <a href="https://www.irisohyama.co.jp/products/tool-diy-material/emergency-supplies/emergency-supplies-separately/water-tank/">アイリスオーヤマの給水容器仕様</a> / <a href="https://www.city.yokohama.lg.jp/kurashi/sumai-kurashi/suido-gesui/suido/torikumi/saigai/katei.html">横浜市の家庭・職場の水の備え</a></p>
    <nav class="chip-row" aria-label="断水対策品の用途">${groups.map(group=>`<a class="chip" href="#restaurant-purpose-${group.key}">${esc(group.label)}（${group.products.length}件）</a>`).join('')}</nav>
    <p><a class="small-button" href="#water-comparison-table">全${products.length}件を比較表で見る</a></p>
    <section class="section" id="products" data-water-products aria-labelledby="water-products-title">
      <h3 id="water-products-title">容量・販売単位を商品写真で確認</h3>
      <div class="product-list">${products.slice(0,6).map((product,index)=>{
        const facts=containerFacts(product);
        const isWater=product.productType === 'water-container';
        return `<article class="card product" ${productFitAttrs(product,note)}>
          ${product.image ? `<img class="product-img" src="${esc(product.image)}" alt="${esc(displayTitle(product))}" width="150" height="150" loading="lazy">` : ''}
          <div><h3>${esc(displayTitle(product))}</h3>
            ${isWater ? `<p>1個あたり: <strong>${facts.liters ? facts.liters+'L' : '容量を選択・確認'}</strong> / 販売個数: <strong>${facts.containers ? facts.containers+'個' : '販売ページで確認'}</strong><br>販売単位の合計: ${facts.totalLiters ? facts.totalLiters+'L' : '要確認'}</p>
            <p>${facts.liters ? `1個に${facts.liters}L入れると、水だけで約${facts.liters}kg。容器の重さは別です。` : '購入する容量と個数を販売ページで確認してください。'}</p>` : `<p>${esc(productDecisionSummary(product,note))}</p>`}
            <p class="price">${esc(displayPrice(product))}</p>
            <p>${esc(product.shopName || '楽天市場')} / レビュー ${esc(product.reviewAverage || '-')}（${esc(product.reviewCount || 0)}件）</p>
            <p>${esc(checks[restaurantPurpose(product)])}</p>
            <a class="button orange" href="${esc(product.url)}" target="_blank" rel="nofollow sponsored noopener" ${productTrackingAttrs(product,note.title,index+1)}>${isWater ? '容量・個数・価格を楽天で確認' : '用途・在庫を楽天で確認'}</a>
          </div>
        </article>`;
      }).join('')}</div>
    </section>
    <h3 id="water-comparison-table">給水・衛生・トイレ用品の比較表</h3>
    <div class="compare-scroll" data-water-comparison><table class="compare-table"><thead><tr><th>商品・価格 / 販売店</th><th>用途 / 容量・個数</th><th>満水時の水の重さ</th><th>購入前の確認</th><th>レビュー（点数・件数）</th></tr></thead><tbody>${groups.flatMap(group=>group.products.map((product,index)=>{
    const facts = containerFacts(product);
    const saleUnit = group.key === 'water' ? `<br><strong>1個あたりの容量: ${facts.liters ? `${facts.liters}L` : '販売元に確認'}</strong><br>販売個数: ${facts.containers ? `${facts.containers}個` : '販売ページで確認'}<br>販売単位の合計: ${facts.totalLiters ? `${facts.totalLiters}L` : '要確認'}` : '';
    return `<tr ${productFitAttrs(product,note)}${index === 0 ? ` id="restaurant-purpose-${group.key}"` : ''}><td class="table-product">${product.image ? `<img src="${esc(product.image)}" alt="" width="72" height="72" loading="lazy"><br>` : ''}${esc(displayTitle(product,46))}<br><small>${esc(product.shopName || '楽天市場')}</small><p>${esc(displayPrice(product))}</p><a class="button" href="${esc(product.url)}" target="_blank" rel="nofollow sponsored noopener" ${productTrackingAttrs(product,note.title,products.indexOf(product)+1)}>楽天で確認する</a></td><td>${esc(group.label)}${saleUnit}</td><td>${facts.liters ? `1個に${facts.liters}L入れると、水だけで約${facts.liters}kg<br>容器の重さは別` : '—'}</td><td>${esc(checks[group.key])}</td><td>${esc(product.reviewAverage || '-')}（${esc(product.reviewCount || 0)}件）</td></tr>`;
  })).join('')}</tbody></table></div></section>`;
}

function comparisonTable(products, note) {
  if (note.slug === 'restaurant-dansui') return restaurantComparison(products, note);
  if (note.slug === 'hoikuen-bousai') {
    const firstByPurpose = new Map(nurseryGroups(products).map(group => [group.key, group.products[0]]));
    return `<section class="section" id="comparison"><div class="section-title"><div><p class="eyebrow">比較表</p><h2>非常食の調理方法・保存期間・価格を比較</h2></div></div><p>給食の代わりに用意する食品は、対象年齢・原材料に加え、水や熱源が使えないときの準備方法を確認してください。水と持出し用品は食品と分けて掲載しています。</p><p class="notice">調理方法は販売情報に明記された表現です。セット全品の条件や戻し時間は販売ページで確認してください。単価は表示価格から切り上げた目安で、送料・クーポン・ポイントは含みません。販売単位の食数は、園児に配る食数とは異なります。対象年齢・内容量を確認してください。</p><div class="plan-summary" id="planSummary" hidden><span>職員・成人の備蓄目安</span><strong id="planSummaryText"></strong><small>園児分は食事形態ごとに別に確認してください。</small></div><div class="compare-scroll"><table class="compare-table"><thead><tr><th>商品・価格 / 販売店</th><th>用途・準備方法</th><th>レビュー（点数・件数）</th><th>保存年数・容量</th><th>人数・利用者の確認</th><th>購入前の確認</th></tr></thead><tbody>${products.map((product, index) => {
      const unit = comparisonUnit(product);
      const purchaseFacts = product.productType === 'food' ? `<p data-nursery-purchase-facts style="font-size:16px">${esc(nurseryPreparation(product))}<br>${unit.quantity && unit.unit === '食' ? `販売単位: ${unit.quantity.toLocaleString('ja-JP')}食<br>1食あたり約${unit.unitPrice.toLocaleString('ja-JP')}円（送料除く）` : '販売単位・単価は販売ページで確認'}</p>` : '';
      return `<tr ${productFitAttrs(product, note)}${firstByPurpose.get(nurseryPurpose(product)) === product ? ` id="nursery-purpose-${nurseryPurpose(product)}"` : ''}>
      <td class="table-product" style="min-width:260px">${product.image ? `<img src="${esc(product.image)}" alt="" width="72" height="72" loading="lazy"><br>` : ''}${esc(displayTitle(product, 46))}${nurseryFoodKindLabel(product)}<br><small>${esc(product.shopName || '楽天市場')}</small><p>${esc(displayPrice(product))}</p>${purchaseFacts}<a class="small-button" style="min-height:48px;max-width:100%;font-size:16px;white-space:normal" href="${esc(product.url)}" target="_blank" rel="nofollow sponsored noopener" ${productTrackingAttrs(product, note.title, index + 1)}>${product.productType === 'food' ? '年齢・原材料を楽天で確認' : '内容・価格を楽天で確認'}</a></td>
      <td>${esc(product.relatedCandidate ? '関連候補' : recommendationClass(product, note))}${product.productType === 'food' ? `<br><strong>${esc(nurseryPreparation(product))}</strong>` : ''}</td>
      <td>${esc(product.reviewAverage || '-')}（${esc(product.reviewCount || 0)}件）</td>
      <td>${esc(storageYears(product))}<br>${esc(extractSpec(product))}</td>
      <td>${esc(targetPeople(product, note))}<br>${esc(suitedFacility(product, note))}</td>
      <td><strong class="fit-result" data-fit-result>${esc(fitTierLabel(product, note))}</strong><br>${esc(cautionForProduct(product, note))}<br><span class="notice">根拠: ${esc(recommendationBasis(product))}</span></td>
    </tr>`;
    }).join('')}</tbody></table></div></section>`;
  }
  if (['water-food-stock', 'emergency-food-office'].includes(note.slug)) {
    const foodPreview = note.slug === 'emergency-food-office';
    return `<section class="section" id="comparison"><div class="section-title"><h2>販売単位の水量・食数と単価を比較</h2></div><div class="plan-summary" id="planSummary" hidden><span>今回の目安</span><strong id="planSummaryText"></strong><small>販売単位の水量・食数と照らして確認してください。</small></div><p class="notice">単価は表示価格から切り上げた目安です。送料・クーポン・ポイントは含みません。食数が同じでも内容量や栄養は異なります。選択式や内訳不明のセットは単価を出していません。</p><div class="compare-scroll"><table class="compare-table"><thead><tr><th>商品</th><th>販売単位の水量・食数</th><th>価格 / 単価の目安</th><th>保存年数</th><th>レビュー（件数）</th><th>購入前の確認</th></tr></thead><tbody>${products.map((product, index) => {
      const unit = comparisonUnit(product);
      const caution = !foodPreview && product.productType === 'water' ? '販売個数・到着時の保存期限・保管条件を確認' : cautionForProduct(product);
      const purchase = `<a class="small-button" style="min-height:48px;width:180px;max-width:100%;font-size:16px;white-space:normal" href="${esc(product.url)}" target="_blank" rel="nofollow sponsored noopener" ${productTrackingAttrs(product, note.title, index + 1)}>${foodPreview ? '食数・価格を楽天で確認' : '内容量・価格を<br>楽天で確認'}</a>`;
      return `<tr ${productFitAttrs(product, note)}><td class="table-product">${product.image ? `<img src="${esc(product.image)}" alt="" width="72" height="72" loading="lazy"><br>` : ''}${esc(displayTitle(product, 46))}<p>${esc(displayPrice(product))}</p>${purchase}</td><td>${unit.quantity ? `${unit.quantity.toLocaleString('ja-JP')}${unit.unit}` : '内訳・販売単位を要確認'}</td><td>${esc(displayPrice(product))}${unit.unitPrice !== null ? `<br><small>1${unit.unit}あたり約${unit.unitPrice.toLocaleString('ja-JP')}円（送料除く）</small>` : '<br><small>単価は要確認</small>'}</td><td>${esc(storageYears(product))}</td><td>${esc(product.reviewAverage || '-')}（${esc(product.reviewCount || 0)}件）</td><td>${esc(caution)}<br><strong data-fit-result>${esc(fitTierLabel(product, note))}</strong></td></tr>`;
    }).join('')}</tbody></table></div></section>`;
  }
  if (note.slug === 'portable-power-kaigo') {
    return `<section class="section" id="comparison"><div class="section-title"><h2>容量・出力・価格を比較</h2><p class="notice">本体のみ・パネル同梱などの販売単位、重量、保証は販売ページで確認</p></div><div class="compare-scroll"><table class="compare-table"><thead><tr><th>商品</th><th>容量（Wh）</th><th>出力（W・商品名表記）</th><th>価格</th><th>レビュー（件数）</th><th>条件の照合・販売ページ</th></tr></thead><tbody>${products.map((product, index) => {
      const facts = productDecisionFacts(product);
      return `<tr ${productFitAttrs(product, note)}><td class="table-product">${esc(displayTitle(product, 46))}</td><td>${esc(facts.powerWh ? `${facts.powerWh.toLocaleString('ja-JP')}Wh` : '要確認')}</td><td>${esc(facts.outputW ? `${facts.outputW.toLocaleString('ja-JP')}W` : '要確認')}</td><td>${esc(displayPrice(product))}${amazonOfferFor(product, note.slug, amazonConfig) ? '<br><small>楽天市場の価格・レビュー</small>' : ''}</td><td>${esc(product.reviewAverage || '-')}（${esc(product.reviewCount || 0)}件）</td><td><strong class="fit-result" data-fit-result>容量・出力を販売ページで照合</strong><br><a class="small-button" href="${esc(product.url)}" target="_blank" rel="nofollow sponsored noopener" ${productTrackingAttrs(product, note.title, index + 1)}>出力・容量を楽天で確認</a>${amazonPurchaseLink(product, note, 'comparison_table')}</td></tr>`;
    }).join('')}</tbody></table></div></section>`;
  }
  return `<section class="section" id="comparison">
    <div class="section-title"><div><p class="eyebrow">比較表</p><h2>価格・レビュー・用途を横並びで確認</h2></div><p class="notice">スマホでは横にスクロールできます</p></div>
    <div class="plan-summary" id="planSummary" hidden><span>今回の目安</span><strong id="planSummaryText"></strong><small>商品ごとの容量・回数と照らして確認してください。</small></div>
    <div class="compare-scroll">
      <table class="compare-table">
        <thead><tr><th>商品</th><th>おすすめ分類</th><th>価格</th><th>レビュー点数</th><th>レビュー件数</th><th>保存年数</th><th>容量または回数</th><th>対象人数の目安</th><th>向いている施設</th><th>注意点 / 詳細</th></tr></thead>
        <tbody>${comparisonRows(products, note)}</tbody>
      </table>
    </div>
  </section>`;
}

function amazonPurchaseLink(product, note, placement) {
  const offer = amazonOfferFor(product, note.slug, amazonConfig);
  if (!offer) return '';
  return `<p><a class="button amazon-link" href="${esc(offer.url)}" target="_blank" rel="nofollow sponsored noopener" data-affiliate-merchant="amazon" data-amazon-asin="${esc(offer.asin)}" data-product-name="${esc(offer.title)}" data-cta-location="${esc(placement)}">Amazonで数量・価格を確認</a></p><p class="notice">Amazonの価格・送料・販売元は移動先で確認してください。</p>`;
}

function productCards(products, note) {
  if (!products.length) {
    return `<article class="card empty"><p class="pill orange">候補を確認中</p><h2>条件を広げて確認してください</h2><p>人数、用途、保管場所、必要回数を先に確認し、関連する備蓄品もあわせて見てください。</p></article>`;
  }
  return products.map((product, index) => `<article class="card product" ${productFitAttrs(product, note)}>
    ${product.image ? `<img class="product-img" src="${esc(product.image)}" alt="${esc(displayTitle(product))}" loading="lazy">` : '<div class="product-img placeholder" aria-hidden="true">商品画像<br>取得待ち</div>'}
    <div>
      <p class="pill navy">${esc(product.relatedCandidate ? '関連候補' : recommendationClass(product, note))}</p>
      <h2>${esc(displayTitle(product))}</h2>${note.slug === 'hoikuen-bousai' ? `\n      ${nurseryFoodKindLabel(product)}` : ''}
      ${product.relatedCandidate ? `<p class="notice">この商品は「${esc(product.relatedFrom || '関連ページ')}」から補完した関連候補です。用途の一致度は販売ページで確認してください。</p>` : ''}
      <p class="summary">${esc(productDecisionSummary(product, note))}</p>${note.slug === 'hoikuen-bousai' && product.productType === 'food' ? `\n      <p>${esc(nurseryPreparation(product))}。セットの内訳・準備方法は販売ページで確認してください。</p>` : ''}
      <strong class="fit-result" data-fit-result>${esc(fitTierLabel(product, note))}</strong>
      <p class="price">${esc(displayPrice(product))}</p>${amazonOfferFor(product, note.slug, amazonConfig) ? '<p>楽天市場の価格・レビュー</p>' : ''}
      <div class="facts">
        <span class="fact">レビュー ${esc(product.reviewAverage || '-')}</span>
        <span class="fact">件数 ${esc(product.reviewCount || 0)}</span>
        <span class="fact">${esc(product.shopName || '楽天市場')}</span>
      </div>
      <div class="spec-grid">
        <div><span>主要スペック</span><strong>${esc(extractSpec(product))}</strong></div>
        <div><span>おすすめ度の根拠</span><strong>${esc(recommendationBasis(product))}</strong></div>
        <div><span>注意点</span><strong>${esc(cautionForProduct(product, note))}</strong></div>
        <div><span>${note.slug === 'hoikuen-bousai' ? '利用者・用途の確認' : '向いている施設'}</span><strong>${esc(suitedFacility(product, note))}</strong></div>
      </div>
      <a class="button orange" href="${esc(product.url)}" target="_blank" rel="nofollow sponsored noopener" ${productTrackingAttrs(product, note.title, index + 1)}>${esc(note.slug === 'toilet-office' ? '回数・袋の構成を楽天で確認' : note.slug === 'portable-power-kaigo' ? '出力・容量を楽天で確認' : note.slug === 'restaurant-dansui' ? '用途・在庫を楽天で確認' : '数量・価格を楽天で確認')}</a>${amazonPurchaseLink(product, note, 'product_card')}
    </div>
  </article>`).join('');
}

function faqSection(note) {
  const items = faqItems(note).map(([q, a]) => `<details><summary>${esc(q)}</summary><p>${esc(a)}</p></details>`).join('');
  return `<section class="section faq" id="faq"><h2>FAQ</h2>${items}</section>`;
}

function relatedLinks(slugs) {
  const links = (slugs || []).map((slug) => {
    const page = pageBySlug(slug);
    return page ? `<a href="${siteUrl}/pages/${esc(slug)}.html">${esc(page.title)}</a>` : '';
  }).filter(Boolean).join('');
  return `<section class="section"><div class="section-title"><h2>関連ページ</h2><p class="notice">災害別・施設別に続けて確認</p></div><div class="link-list">${links}</div></section>`;
}

function purchaseExamples(products, slug) {
  const nursery = slug === 'hoikuen-bousai';
  const foodOnly = slug === 'emergency-food-office';
  const deduct = slug === 'office-stockpile-quantity';
  const combined = deduct || slug === 'office-bichiku';
  const fixed = products.filter(p => p.image && !p.relatedCandidate && !isSupplementalCandy(p) && !p.priceIsFromVariant);
  const water = foodOnly ? [] : procurementCandidates(fixed, 'water', nursery || (combined && !deduct) ? 1 : 2);
  const food = procurementCandidates(fixed, 'food', foodOnly ? 3 : 1);
  if (!nursery && ((!water.length && !food.length) || (combined && (!water.length || !food.length)))) {
    return '<p id="order-plan">販売単位を確認できる商品が揃っていないため、<a href="#quantity">必要量を計算</a>し、販売店の入数と価格をご確認ください。</p>';
  }
  const compareWater = deduct && water.length === 2;
  const items = nursery ? [...food, ...water] : [...water, ...food];
  if (!items.length) return '';
  const rows = items.map(({product:p, quantity, unit}, i) => {
    const drink = p.productType === 'water';
    const bottle = drink && p.titleRaw.normalize('NFKC').match(/(\d+(?:\.\d+)?)\s*(ml|l)(?![a-z])/i);
    const count = drink && p.titleRaw.normalize('NFKC').match(/(\d+)\s*本/);
    const name = drink && bottle && count ? `保存水 ${bottle[1]}${bottle[2].toLowerCase()==='ml'?'ml':'L'} × ${count[1]}本` : nurseryFoodKind(p) || displayTitle(p,32);
    const check = drink ? '保存期限と送料' : nursery ? '対象年齢と原材料' : '献立と調理方法';
    const singleCase = drink && /(?:^|[^\d.])1\s*ケース(?!\s*(?:あたり|当たり|[×x]))/.test(p.titleRaw.normalize('NFKC'));
    const pack = !drink ? 'セット' : singleCase ? 'ケース' : '点';
    return `<article data-offer-kind="${p.productType}" data-size="${quantity}"${nursery ? '' : ` data-pack-label="${pack}"`}${foodOnly ? ` id="meal-pack-${i+1}"` : ''}>
      <img src="${esc(p.image)}" width="88" height="88" alt="">
      <div><h3>${esc(name.replace('アルファ米・ご飯','アルファ米'))}${drink ? '' : nursery ? ' ／ 非常食' : ' '+quantity+'食セット'}</h3>
      ${compareWater && drink ? `<p>保存期間：${esc(storageYears(p))}</p><label class="water-choice"><input type="radio" name="budget-water" value="${i}" aria-label="${esc(name)}を予算に反映"${i===0?' checked':''}>予算に反映</label>` : ''}
      <p>${quantity}${unit}入り ／ ${nursery || pack==='点' ? '' : '1'+pack+' '}${esc(displayPrice(p))}（1${unit}約${yen(Math.ceil(p.price/quantity))}）</p>
      ${nursery && !drink ? '<p>販売上の食数です。園児への配布数とは異なります。</p>' : '<strong data-offer-total aria-live="polite"></strong>'}
      </div><a class="button orange" href="${esc(p.url)}" target="_blank" rel="nofollow sponsored noopener" ${productTrackingAttrs(p, nursery ? '保育園の備蓄' : '会社の備蓄',i+1)}>楽天で${check}を確認</a>
    </article>`;
  });
  return `<style>
    .stock-offers{margin:16px 0;max-width:980px;color:#153f40;font-size:16px}
    .stock-offers article{display:grid;grid-template-columns:88px minmax(0,1fr) minmax(200px,30%);gap:12px;align-items:center;padding:14px 0;border-top:1px solid var(--rule)}
    .stock-offers img{object-fit:contain;background:white}
    .stock-offers h3,.stock-offers p{margin:0 0 4px;font-size:16px;line-height:1.55}
    .stock-offers strong{display:block;color:#165952}
    .stock-offers .button{min-height:48px;font-size:16px;white-space:normal;text-align:center;text-wrap:balance;padding:10px 26px 10px 10px;background:#b94b05;color:white}
    .stock-offers input{width:105px;min-height:44px;margin:6px 0}
    @media(max-width:760px){.stock-offers article{grid-template-columns:72px minmax(0,1fr)}.stock-offers img{width:72px;height:72px}.stock-offers .button{grid-column:1/-1}}
  </style>
  <section class="stock-offers" ${nursery ? '' : 'id="order-plan" '}aria-label="販売単位と費用">
    ${nursery ? '<p><a href="#nursery-children">園児の食数を計算</a> ／ <a href="#nursery-stock-list">備蓄リスト</a></p>' : `
    <style>
      #order-plan{scroll-margin-top:100px}
      #order-plan h2,#order-plan h3,#order-plan [data-order-sum]{text-wrap:balance}
      .order-sizes{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin:10px 0}
      .order-sizes button{border:1px solid #567873;background:white;color:#164b48;font:inherit;font-weight:700;min-height:44px;padding:6px 12px;cursor:pointer;border-radius:5px}
      .order-sizes button[aria-pressed=true]{color:white;background:#104e4b}
      .order-sizes a{min-height:44px;display:inline-flex;align-items:center}
      .stock-offers [data-order-sum]{font-size:20px;padding:10px 0}
    </style>
    <h2>${deduct ? '在庫を引いた保存水・非常食の発注予算' : combined ? '水と食料をまとめて発注する場合' : foodOnly ? '非常食の発注数と余りを比較' : '保存水のケース単価と購入総額'}</h2>
    <div class="order-sizes" role="group" aria-label="職員数を変更">職員数
      ${[10,30,50,100].map(n=>`<button type="button" data-order-staff="${n}" aria-pressed="false">${n}人</button>`).join('')}
      <a href="#quantity">日数・来客数を変更</a>
    </div>
    <p><strong data-offer-plan></strong></p>
    ${combined ? '<strong data-order-sum aria-live="polite"></strong>' : foodOnly ? `<style>
      [data-meal-summary]{border-left:4px solid #005c59;background:#edf7f5;padding:12px 16px;margin:12px 0}
      [data-meal-summary] a{display:flex;align-items:center;min-height:44px;line-height:1.55;text-decoration:underline;text-underline-offset:3px;color:#005c59}
      [id^="meal-pack-"]{scroll-margin-top:96px}
      [id^="meal-pack-"]:target{background:#edf7f5}
    </style>
    <label for="availableMeals">期限内で使える非常食の在庫（食）</label>
    <input type="number" class="calc-input" min="0" max="100000000" step="1" value="0" id="availableMeals" autocomplete="off">
    <strong id="mealGap" aria-live="polite"></strong>
    <div data-meal-summary aria-live="polite" hidden></div>
    <p>同じ商品だけで不足分を揃えた場合の金額です。献立や調理に必要な水、送料もご確認ください。</p>` : '<p>保存水は各商品だけで必要量を揃えた場合の金額です。</p>'}
    ${deduct ? '<a href="#procurement">使える在庫を入力する</a><p>下の個別見積もりとは別の購入例です。水と食料の在庫だけを反映します。</p>' : ''}`}
    ${compareWater ? '<p>個別に配るなら小容量、共用なら大容量が候補です。合計には選択した保存水だけを含みます。</p>' : ''}
    ${rows.map((row,i)=>nursery && items[i].unit==='L' ? '<label>園で決めた飲用・調理用の不足量 <input id="nursery-litres" class="calc-input" type="number" min="0" max="100000" step="0.1" placeholder="例：60"> L</label>'+row : row).join('')}
    <p>掲載価格で試算（送料別）。到着時の残り保存期間・購入上限・納期は販売ページでご確認ください。</p>
    ${nursery ? `<p><a href="${siteUrl}/pages/water-food-stock.html">職員用の保存水をボトルサイズと1L単価で比較する</a></p>` : `
    <p>法人でのまとめ買いは、必要数の一括配送、分納時の送料、請求書・領収書の発行可否を販売店で確認してください。</p>
    <p>${deduct ? '' : '<a href="#comparison">比較表を見る</a> ／ '}
    ${(combined ? [['water-food-stock','保存水のケース単価'],['emergency-food-office','非常食のセット別予算']] : [['office-stockpile-quantity','水と食料の発注予算']]).map(([to,label])=>{
      const path=`${siteUrl}/pages/${to}.html#order-plan`;
      return `<a data-stock-plan="order" data-plan-path="${path}" href="${path}">${label}</a>`;
    }).join(' ／ ')}</p>`}
  </section>`;
}

function pageDescription(page, note) {
  if (page.slug === 'office-bichiku') return '法人の防災備蓄をまとめ買いする前に、10人・30人・50人・100人の保存水と非常食の発注数と予算を試算。分納や送料、納期の確認点も紹介します。';
  if (page.slug === 'emergency-food-office') return '職員用の非常食を法人でまとめて購入する場合のセット数・総額・余る食数を比較。人数と備蓄日数から、必要食数と発注予算を試算できます。保存期間や調理に必要な水・加熱の有無も確認できます。';
  if (page.slug === 'water-food-stock') return '会社の備蓄水は1人あたり何L、何箱でいくら？人数と日数から保存水と非常食の必要量を試算。1Lあたりの価格と購入総額、配りやすい小容量と共用の大容量を比較できます。';
  if (page.slug === 'toilet-office') return '会社・事業所の簡易トイレを回数・袋の構成・価格で比較。10人150回、30人450回、50人750回を3日分の目安に、凝固剤と処理袋の同梱表記がある商品の購入点数・概算総額を確認できます。送料・防臭袋・納期は販売ページで確認してください。';
  if (page.slug === 'portable-power-kaigo') return '介護施設の停電に備えるポータブル電源を容量Wh・出力W・価格で比較。機器ごとの消費電力と台数から合計Wを出し、使用時間に応じた必要容量の目安を計算できます。医療機器への適合・起動時電力は別途確認してください。';
  if (page.slug === 'restaurant-dansui') return '飲食店の断水に備える給水タンク・衛生用品・簡易トイレを用途別に比較。10L・15L・20Lの容量、1個とセットの違い、満水時の水の重さを確認できます。飲用可否や手洗い・営業判断の注意点も掲載。';
  if (page.slug === 'hoikuen-bousai') return '保育園の防災備蓄リストを、園児の食料・水・衛生用品・灯り・職員用に分けて確認。必要量の数え方と購入前の確認点を掲載し、非常食を水・加熱の要否、保存期間、販売単位で比較できます。乳幼児の食事形態・原材料は個別に確認してください。';
  const disasters = (note.disasters || []).join('、');
  return `${page.title}。${note.problem} ${note.conclusion} 想定する災害は${disasters}。比較表、選び方、必要数量、FAQから購入前の確認点を整理できます。`;
}

function pageSeoTitle(page) {
  const titles = {
    'office-bichiku': '法人向け防災備蓄のまとめ買い｜人数別の水と食料の発注予算',
    'toilet-office': '会社の簡易トイレは何回分？10・30・50人の必要数と商品比較',
    'blackout-power': '会社の停電対策用品比較｜ポータブル電源・ライト',
    'water-food-stock': '会社の備蓄水は何ケース？保存水のケース単価と必要量',
    'emergency-food-office': '法人向け非常食セット比較｜人数別の必要食数と発注費用',
    'hoikuen-bousai': '保育園の防災備蓄リストと非常食比較',
    'portable-power-kaigo': '介護施設向けポータブル電源比較｜容量・出力で選ぶ',
    'restaurant-dansui': '給水タンク10L・20Lと断水対策用品比較｜飲食店の備え'
  };
  return titles[page.slug] || page.title;
}

const stockpileChecklistGroups = [
  {
    title: '前提を決める',
    intro: '数量を出す前に、誰が何日待機するかを決めます。',
    items: [
      ['対象人数', '従業員・職員に、来客・利用者の想定人数を加える'],
      ['待機日数', 'まず3日分を出発点に、地域と建物の条件で調整する'],
      ['保管場所', '浸水、転倒、高温を避け、配布しやすい場所を決める']
    ]
  },
  {
    title: '水・食料',
    intro: '飲料と食事を人数・日数で確認します。',
    items: [
      ['保存水', '1人1日3Lを計画時の目安にする'],
      ['非常食', '1人1日3食を目安にし、調理水や加熱の要否も見る'],
      ['食物アレルギー', '原材料表示と利用者・職員への配布方法を確認する']
    ]
  },
  {
    title: 'トイレ・衛生',
    intro: '便器があっても断水や排水停止で使えない場合に備えます。',
    items: [
      ['簡易トイレ一式', '凝固剤、排便袋、防臭袋が揃っているか確認する'],
      ['必要回数', '1人1日5回を目安に人数・日数分を計算する'],
      ['手指衛生', '水を使わない手指衛生用品とウェットタオルを分けて備える']
    ]
  },
  {
    title: '停電・情報',
    intro: '照明、連絡、情報収集を止めないための備えです。',
    items: [
      ['ライト', '共用ライトに加え、両手を使える照明も検討する'],
      ['充電手段', 'スマートフォン、通信機器など優先機器を先に決める'],
      ['情報収集', 'ラジオ、予備電池、連絡先の紙控えを確認する']
    ]
  },
  {
    title: '防寒・安全',
    intro: '待機中の体温維持と、けがへの初期対応を確認します。',
    items: [
      ['毛布・保温シート', '1人1枚を目安にし、床からの冷えも考える'],
      ['救急用品', '使用期限、補充担当、設置場所を確認する'],
      ['移動時の安全', '履物、手袋、ヘルメットなど施設の危険に合わせて選ぶ']
    ]
  },
  {
    title: '運用・点検',
    intro: '備蓄は購入後の管理方法まで決めておきます。',
    items: [
      ['期限管理', '品目、数量、期限、保管場所を一覧にする'],
      ['配布・使用担当', '誰が開錠し、配り、在庫を記録するか決める'],
      ['連絡と見直し', '緊急連絡先と、年1回以上の点検時期を共有する']
    ]
  }
];

const facilityChecklistGroups = {
  office: {
    label: '会社・小規模オフィス',
    items: [
      ['社内待機場所', '通路を塞がず、座って待機できる場所を決める'],
      ['帰宅困難者用品', '水、食料、トイレ、防寒を人数分まとめて確認する'],
      ['充電の優先順位', '連絡用端末、照明、PCなど使用順を決める'],
      ['取引先との連絡', '電話が使えない場合の連絡手段を決める']
    ]
  },
  restaurant: {
    label: '飲食店',
    items: [
      ['飲料水と作業水', '飲用、手洗い、清掃に使う水を分けて考える'],
      ['断水時の衛生', '手指、器具、トイレの運用を個別に決める'],
      ['廃棄物の保管', '厚手袋、消臭袋、ふた付き容器を確認する'],
      ['営業判断', '断水・停電時に提供を止める条件と連絡手順を決める']
    ]
  },
  nursery: {
    label: '保育園・幼稚園',
    items: [
      ['園児と職員の人数', '年齢別の園児数、職員数、来園者を分けて確認する'],
      ['食物アレルギー', '個別対応食と誤配を防ぐ表示方法を確認する'],
      ['乳幼児用品', '必要な場合はミルク、哺乳用品、おむつを年齢別に確認する'],
      ['引き渡し手順', '保護者への連絡と本人確認の方法を紙でも残す']
    ]
  },
  care: {
    label: '介護施設',
    items: [
      ['利用者と職員の人数', '利用者、夜勤職員、来訪者を時間帯別に確認する'],
      ['電源が必要な機器', '消費電力と稼働時間を確認し、メーカーや専門業者へ相談する'],
      ['食事・水分の個別条件', 'アレルギー、食形態、嚥下などの条件を個別に確認する'],
      ['排泄とプライバシー', 'トイレ回数、介助用品、目隠しや動線を確認する']
    ]
  }
};

function stockpileChecklistRowsHtml(items, scope) {
  return items.map(([label, detail], index) => `<label class="checklist-row">
    <input type="checkbox" data-stockpile-check data-check-id="${esc(scope)}-${index + 1}">
    <span><strong>${esc(label)}</strong><small>${esc(detail)}</small></span>
    <span class="check-state">未確認</span>
  </label>`).join('');
}

function stockpileChecklistCsv() {
  const rows = [['区分', '施設', '確認項目', '目安・確認内容', '担当', '確認日', '状態', 'メモ']];
  for (const group of stockpileChecklistGroups) {
    for (const [label, detail] of group.items) rows.push([group.title, '共通', label, detail, '', '', '未確認', '']);
  }
  for (const facility of Object.values(facilityChecklistGroups)) {
    for (const [label, detail] of facility.items) rows.push(['施設別', facility.label, label, detail, '', '', '未確認', '']);
  }
  const csvCell = (value) => `"${String(value).replace(/"/g, '""')}"`;
  return `\uFEFF${rows.map((row) => row.map(csvCell).join(',')).join('\r\n')}\r\n`;
}

function checklistQuantitySection() {
  return `<section class="section card calc-card" id="quantity">
    <div class="section-title"><div><p class="eyebrow">必要数量の目安</p><h2>人数と待機日数を入力</h2></div><p class="notice">計画を始めるための目安です。施設条件に合わせて調整してください。</p></div>
    <div class="calc-grid">
      <label>従業員・職員数<input class="calc-input" id="staffCount" type="number" min="0" value="10"></label>
      <label>待機日数<input class="calc-input" id="daysCount" type="number" min="1" value="3"></label>
      <label>来客・利用者数<input class="calc-input" id="visitorCount" type="number" min="0" value="0"></label>
    </div>
    <div class="estimate-grid" aria-live="polite">
      <div><span>保存水</span><strong id="waterEstimate">90L</strong><small>1人1日3Lの目安</small></div>
      <div><span>食料</span><strong id="foodEstimate">90食</strong><small>1人1日3食の目安</small></div>
      <div><span>簡易トイレ</span><strong id="toiletEstimate">150回分</strong><small>1人1日5回の目安</small></div>
      <div><span>毛布・保温シート</span><strong id="blanketEstimate">10枚</strong><small>1人1枚の目安</small></div>
    </div>
    <h3>現在庫と照らし、不足する品目を比較</h3>
    <p class="notice">表示量をそのまま買い足すのではなく、期限内の在庫を差し引いてください。園児の食事や介護施設の個別条件は、年齢・食事形態・施設の方針に合わせて確認してください。</p>
    <p><a class="button" data-stock-plan="procurement" data-plan-path="${siteUrl}/pages/office-stockpile-quantity.html#procurement" href="${siteUrl}/pages/office-stockpile-quantity.html?staff=10&amp;days=3&amp;visitors=0#procurement">不足数・購入個数・予算を確認</a></p>
    <nav class="stock-plan-grid" aria-label="不足品を比較">
      <a class="stock-plan-link" data-stock-plan="water_food" data-plan-path="${siteUrl}/pages/water-food-stock.html" href="${siteUrl}/pages/water-food-stock.html?staff=10&amp;days=3&amp;visitors=0#comparison"><span>保存水・非常食</span><strong id="waterFoodPlanLabel">10人・3日分を比較</strong><small>水量・食数・保存年数・単価を確認</small></a>
      <a class="stock-plan-link" data-stock-plan="food" data-plan-path="${siteUrl}/pages/emergency-food-office.html" href="${siteUrl}/pages/emergency-food-office.html?staff=10&amp;days=3&amp;visitors=0#comparison"><span>会社向け非常食セット</span><strong id="foodPlanLabel">90食分の候補を比較</strong><small>食数・調理用の水・原材料を確認</small></a>
      <a class="stock-plan-link" data-stock-plan="toilet" data-plan-path="${siteUrl}/pages/toilet-office.html" href="${siteUrl}/pages/toilet-office.html?staff=10&amp;days=3&amp;visitors=0#comparison"><span>簡易トイレ</span><strong id="toiletPlanLabel">150回分を比較</strong><small>回数・保存年数・袋や凝固剤の構成を確認</small></a>
    </nav>
  </section>`;
}

function checklistPageHtml(page) {
  const baseNote = pageNotes[page.slug];
  const note = { ...baseNote, title: page.title, slug: page.slug };
  const canonical = `${siteUrl}/pages/${page.slug}.html`;
  const title = '会社の防災備蓄チェックリスト｜人数計算・印刷・CSV';
  const description = '会社、店舗、保育園、介護施設の防災備蓄を無料で点検。従業員・来客の人数と待機日数から、保存水、非常食、簡易トイレ、毛布の目安を計算し、施設別チェックリストを印刷・PDF保存・CSV取得できます。';
  const groupHtml = stockpileChecklistGroups.map((group, index) => `<section class="checklist-group">
    <h2>${esc(group.title)}</h2>
    <p>${esc(group.intro)}</p>
    <div class="checklist-rows">${stockpileChecklistRowsHtml(group.items, `base-${index + 1}`)}</div>
  </section>`).join('');
  const facilityOptions = Object.entries(facilityChecklistGroups)
    .map(([value, facility]) => `<option value="${esc(value)}">${esc(facility.label)}</option>`)
    .join('');
  const facilityPanels = Object.entries(facilityChecklistGroups)
    .map(([value, facility]) => `<div class="facility-panel" data-facility-panel="${esc(value)}" ${value === 'office' ? '' : 'hidden'}>
      <div class="checklist-rows">${stockpileChecklistRowsHtml(facility.items, `facility-${value}`)}</div>
    </div>`)
    .join('');
  const body = `<section class="hero">
    <p class="eyebrow">無料・登録不要</p>
    <h1>会社・事業所の防災備蓄チェックリスト</h1>
    <p class="lead">会社、店舗、保育園、介護施設で、地震・台風・停電・断水・帰宅困難者に備える品目を点検できます。従業員や利用者の人数と待機日数を入れて必要量の目安を出し、保管場所、期限、配布手順まで確認してください。</p>
    <div class="hero-meta">
      <span class="pill navy">人数計算</span>
      <span class="pill navy">施設別項目</span>
      <span class="pill orange">印刷・PDF保存</span>
      <span class="pill">CSVテンプレート</span>
      <span class="pill">最終更新: ${esc(updatedDate())}</span>
    </div>
    <div class="hero-actions">
      <a class="button orange" href="#quantity">必要量を計算する</a>
      <a class="button secondary" href="#checklist">チェックを始める</a>
    </div>
    <nav class="jump-nav" aria-label="ページ内目次">
      <span>このページの流れ</span>
      <a class="chip" href="#quantity">人数計算</a>
      <a class="chip" href="#checklist">共通備蓄</a>
      <a class="chip" href="#facility">施設別</a>
      <a class="chip" href="#sources">公的資料</a>
      <a class="chip" href="#faq">FAQ</a>
    </nav>
  </section>
  <section class="section checklist-use" aria-label="チェックリストの使い方">
    <div><strong>1. 人数と日数を入力</strong><span>従業員・職員に来客・利用者を加えます。</span></div>
    <div><strong>2. 現在庫を確認</strong><span>数量だけでなく、期限と保管場所も見ます。</span></div>
    <div><strong>3. 印刷して共有</strong><span>担当者と確認日を書き込み、定期点検に使います。</span></div>
  </section>
  <div data-stockpile-tool>
    ${checklistQuantitySection()}
    <section class="section stockpile-tool" id="checklist">
      <div class="stockpile-tool-head">
        <div><p class="eyebrow">共通の備蓄・運用</p><h2>購入前に確認する18項目</h2><p>商品を選ぶ前に、必要数と管理方法の抜けを確認します。</p></div>
        <div class="check-progress" aria-live="polite"><strong><span id="stockpileCheckedCount">0</span> / <span id="stockpileTotalCount">22</span></strong><span>表示中の項目を確認済み</span></div>
      </div>
      <div class="checklist-groups">${groupHtml}</div>
      <section class="facility-checks" id="facility">
        <div class="facility-picker">
          <div><p class="eyebrow">施設別の追加確認</p><h2>施設を選ぶ</h2></div>
          <label>施設の種類<select class="facility-select" id="facilityType">${facilityOptions}</select></label>
        </div>
        ${facilityPanels}
      </section>
      <div class="checklist-actions">
        <button class="button orange" type="button" data-print-checklist>印刷・PDF保存</button>
        <a class="button secondary" href="${siteUrl}/downloads/jigyousho-bousai-checklist.csv" download data-download-checklist>CSVをダウンロード</a>
        <p class="notice">ブラウザの印刷画面で「PDFに保存」を選べます。入力内容は外部へ送信しません。</p>
      </div>
    </section>
  </div>
  <section class="section two">
    <article class="card"><h2>不足が見つかったら</h2><p>不足品は、水・食料、簡易トイレ、停電対策の順に分けると比較しやすくなります。下の関連ページで容量、回数、保存年数、価格を確認してください。</p></article>
    <article class="card"><h2>チェック後に決めること</h2><p>購入担当、保管担当、期限の点検日、災害時に配る担当を決め、チェックリストを共有場所に保管します。</p></article>
  </section>
  <div id="sources">${sourceSection(page.slug)}</div>
  ${relatedLinks(note.related)}
  ${faqSection(note)}
  <section class="section card"><h2>利用上の注意</h2><p>表示する数量は計画を始めるための目安です。建物、地域、季節、勤務形態、利用者の状態、自治体や業界の方針に合わせて調整してください。医療機器、介護機器、食品アレルギー、施設運用に関わる備蓄は、メーカー、専門業者、施設管理者に確認してください。</p></section>
  ${structuredData(
    webPageJsonLd(title, description, canonical, sourceUrlsFor(page.slug)),
    breadcrumbJsonLd([{ name: '事業所防災備蓄チェックリスト', url: canonical }]),
    faqJsonLd(faqItems(note)),
    jsonLd({
      '@context': 'https://schema.org',
      '@type': 'WebApplication',
      name: '事業所防災備蓄チェックリスト',
      description,
      url: canonical,
      applicationCategory: 'BusinessApplication',
      operatingSystem: 'Web browser',
      inLanguage: 'ja',
      offers: { '@type': 'Offer', price: 0, priceCurrency: 'JPY' },
      featureList: ['人数別の備蓄量計算', '施設別チェックリスト', '印刷・PDF保存', 'CSVテンプレート']
    })
  )}`;
  return layout(title, body, description, canonical, { crumbs: ['事業所防災備蓄チェックリスト'] });
}

function median(values = []) {
  const numbers = values.map(Number).filter((value) => Number.isFinite(value) && value > 0).sort((a, b) => a - b);
  if (!numbers.length) return 0;
  const middle = Math.floor(numbers.length / 2);
  return numbers.length % 2 ? numbers[middle] : Math.round((numbers[middle - 1] + numbers[middle]) / 2);
}

function yenAmount(value) {
  return Number(value || 0).toLocaleString('ja-JP') + '円';
}

function marketSnapshotSection(products, note) {
  if (!['toilet-office', 'portable-power-kaigo', 'office-bichiku'].includes(note.slug)) return '';
  const prices = products.map((product) => Number(product.price || 0)).filter((value) => value > 0).sort((a, b) => a - b);
  const facts = products.map((product) => productDecisionFacts(product));
  const stats = [
    ['掲載候補', `${products.length}件`, '比較表と商品カードに掲載'],
    ['価格の中央値', yenAmount(median(prices)), '掲載価格を小さい順に並べた中央'],
    ['掲載価格の幅', prices.length ? `${yenAmount(prices[0])}～${yenAmount(prices[prices.length - 1])}` : '要確認', '送料・数量違いは販売ページで確認']
  ];
  let title = '掲載商品の比較データ';
  let intro = '掲載商品の価格と仕様を同じ条件で見比べるための集計です。販売単位や送料は購入前に確認してください。';
  if (note.slug === 'toilet-office') {
    const uses = facts.map((item) => Number(item.toiletUses || 0)).filter((value) => value > 0).sort((a, b) => a - b);
    const complete = facts.filter((item) => item.toiletSupplyType === 'complete-kit').length;
    stats.push(['凝固剤・処理袋のセット', `${complete}件`, '商品名・説明で両方を確認できた候補']);
    stats.push(['回数表記を確認できた候補', `${uses.length}件`, uses.length ? `${uses[0]}～${uses[uses.length - 1]}回分の表記` : '販売ページで確認']);
    title = '掲載商品の価格とセット構成';
    intro = '価格だけでなく、凝固剤・処理袋がそろうか、何回分かを掲載情報から確認しています。';
  } else if (note.slug === 'portable-power-kaigo') {
    const capacities = facts.map((item) => Number(item.powerWh || 0)).filter((value) => value > 0).sort((a, b) => a - b);
    const outputs = facts.map((item) => Number(item.outputW || 0)).filter((value) => value > 0).sort((a, b) => a - b);
    stats.push(['Wh容量を確認できた候補', `${capacities.length}件`, capacities.length ? `${capacities[0].toLocaleString('ja-JP')}～${capacities[capacities.length - 1].toLocaleString('ja-JP')}Wh` : '販売ページで確認']);
    stats.push(['定格出力を確認できた候補', `${outputs.length}件`, outputs.length ? `${outputs[0].toLocaleString('ja-JP')}～${outputs[outputs.length - 1].toLocaleString('ja-JP')}W` : '販売ページで確認']);
    title = '掲載商品の容量・出力確認状況';
    intro = '容量Whと定格出力Wを両方確認できる候補を優先し、保管・使用時の安全情報も合わせて掲載しています。';
  } else {
    const sets = facts.filter((item) => item.productType === 'disaster-set').length;
    const shared = facts.filter((item) => ['water', 'food'].includes(item.productType)).length;
    const supplements = Math.max(products.length - sets - shared, 0);
    stats.push(['配布・セット候補', `${sets}件`, '従業員への配布または共有方法を確認']);
    stats.push(['水・食料の共有備蓄', `${shared}件`, '人数と待機日数から必要箱数を確認']);
    stats.push(['不足品の補充候補', `${supplements}件`, 'トイレ・防寒・給水用品など']);
    title = '掲載商品の買い方別内訳';
    intro = '配布セット、水・食料の共有備蓄、不足品の補充に分けて比べられます。';
  }
  return `<section class="section card snapshot-section" data-market-snapshot="${esc(note.slug)}">
    <div class="section-title"><div><p class="eyebrow">掲載${products.length}商品の集計</p><h2>${esc(title)}</h2><p>${esc(intro)}</p></div><p class="notice">${esc(updatedDate())}時点</p></div>
    <div class="estimate-grid">${stats.map(([label, value, detail]) => `<div><span>${esc(label)}</span><strong>${esc(value)}</strong><small>${esc(detail)}</small></div>`).join('')}</div>
  </section>`;
}
function purchaseDecisionGuide(slug) {
  const guides = {
    'water-food-stock': {
      title: '保存水は総水量・持ち運び・保管場所で選ぶ',
      rows: [
        ['配布しやすさを優先', '小容量ボトルの本数と、1人へ何本渡すか', '本数だけでなく、容量 × 本数の総水量を確認'],
        ['共有して使う', '大容量ボトルと紙コップ、開封後の扱い', '重さ、階段での運搬、注ぎやすさも確認'],
        ['食品と一緒に備える', '飲用・調理に使う水と、生活用水を区別', '食品セットの水量を確認し、別売の水と二重計上しない']
      ],
      note: '3Lは1人1日の飲料・調理用水の目安です。手洗い・清掃などに必要な水は別に検討してください。',
      source: 'https://www.maff.go.jp/j/syokuiku/plan/4_plan/togo/html/part8.html'
    },
    'emergency-food-office': {
      title: '非常食は食数だけでなく、配れる状態かを確認',
      rows: [
        ['水や熱源を使いにくい', '開封して食べられるものか、調理方法の表示', '缶切り・スプーン・ごみ袋が必要かも確認'],
        ['アルファ米を備える', '必要な水量、湯と水それぞれの待ち時間', '配布開始までの時間と、作る人数を見積もる'],
        ['まとめて購入する', '総食数と主食・おかず・菓子の内訳', '「点数」「種類数」を食数として数えない'],
        ['個別の食事配慮が必要', '原材料・アレルギー表示・食事形態', '商品名だけで適合を判断せず、対象者と施設管理者に確認']
      ],
      note: '1食単価は価格比較の補助です。1袋で必要な栄養が満たせるとは限りません。主食だけに偏らず、組み合わせと配布方法を確認してください。',
      source: 'https://www.maff.go.jp/j/zyukyu/foodstock/chapter06.html'
    },
    'toilet-office': {
      title: '携帯トイレは回数と袋の構成をそろえて比較',
      rows: [
        ['初めてそろえる', '凝固剤・処理袋・保管用の袋の同梱数', '「100回分」でも各袋が100枚あるとは限らない'],
        ['備蓄の不足分を補充', '今ある凝固剤と袋の数量・使用条件', '凝固剤のみ、袋のみの商品をセットと混同しない'],
        ['使用後を保管する', '一時保管場所、密閉方法、自治体の処分方法', '臭い対策だけでなく、動線と衛生管理を確認']
      ],
      note: '1人1日5回は備蓄計画の目安です。職員・来客・利用者の人数、滞在日数、施設の事情に合わせて調整してください。',
      source: 'https://www.bousai.go.jp/kohou/kouhoubousai/r06/111/news_08.html'
    }
  };
  const guide = guides[slug];
  if (!guide) return '';
  const toilet = slug === 'toilet-office';
  const quantityGuide = toilet ? '' : `<h3>10人・30人・50人・100人の3日分の目安</h3><div class="compare-scroll"><table class="compare-table"><thead><tr><th>職員・来客などの合計</th><th>水量</th><th>食数</th></tr></thead><tbody>${[10,30,50,100].map(people => `<tr><td>${people}人</td><td>${(people * 9).toLocaleString('ja-JP')}L</td><td>${(people * 9).toLocaleString('ja-JP')}食</td></tr>`).join('')}</tbody></table></div><p class="notice">成人を想定した計画用の概算です。乳幼児や食事制限がある方の必要量・内容は別に確認してください。</p>`;
  return `<section class="section" id="purchase-checks"><h2>${guide.title}</h2><div class="compare-scroll"><table class="compare-table"><thead><tr><th>用途・状況</th><th>比較する点</th><th>注文前に確認</th></tr></thead><tbody>${guide.rows.map(row => `<tr>${row.map(cell => `<td>${cell}</td>`).join('')}</tr>`).join('')}</tbody></table></div><p>${guide.note}</p><p><a href="${guide.source}">数量・食品備蓄の公的資料を確認する</a></p>${quantityGuide}<a class="small-button" href="#quantity">施設の人数・日数で計算する</a></section>`;
}

function pageHtml(page) {
  if (page.slug === 'bcp-stockpile-checklist') return checklistPageHtml(page);
  const baseNote = pageNotes[page.slug] || {
    audience: '事業所',
    disasters: ['地震', '台風'],
    conclusion: `${page.title}は、用途と人数を先に決めてから商品候補を比較します。`,
    mustHave: ['水', '食料', '簡易トイレ', '衛生用品'],
    problem: `${page.keyword}を比較したい方向けです。`,
    checks: ['必要数を見る', '保管場所を見る', '期限管理を見る', '購入前に最新価格を見る'],
    avoid: '商品名だけで選ばず、用途に合うかを確認します。',
    related: ['office-bichiku']
  };
  const note = { ...baseNote, title: page.title, slug: page.slug };
  const displayHeading = ['hoikuen-bousai','water-food-stock','office-bichiku','emergency-food-office'].includes(page.slug) ? pageSeoTitle(page) : page.slug === 'restaurant-dansui' ? '飲食店の断水対策・給水タンク比較' : page.title;
  const ownProducts = page.products || [];
  const candidates = effectiveProducts(page, note, 8);
  const products = page.slug === 'hoikuen-bousai' ? nurseryGroups(candidates).flatMap(group => group.products) : page.slug === 'restaurant-dansui' ? restaurantGroups(candidates).flatMap(group => group.products) : candidates;
  const canonical = `${siteUrl}/pages/${page.slug}.html`;
  const description = pageDescription(page, note);
  const powerFirst = page.slug === 'portable-power-kaigo';
  const nurseryFirst = page.slug === 'hoikuen-bousai';
  const restaurantFirst = page.slug === 'restaurant-dansui';
  const foodFirst = page.slug === 'emergency-food-office';
  const introduction = nurseryFirst ? '園児の食料、水、おむつ、衛生用品、灯り、職員用の備蓄をリストで確認します。非常食は、対象年齢・原材料・水や加熱の要否を照合して比較。園児用と職員用を分け、足りない品目から確認してください。' : note.problem;
  const quantityFirst = powerFirst || ['toilet-office', 'office-bichiku', 'water-food-stock', 'emergency-food-office'].includes(page.slug);
  const primaryAction = page.slug === 'toilet-office'
    ? '必要回数を計算する'
    : page.slug === 'office-bichiku'
      ? '人数から必要数を確認する'
      : ['water-food-stock', 'emergency-food-office'].includes(page.slug)
        ? '人数と日数から必要量を確認する'
        : nurseryFirst ? '非常食の候補を比較する'
          : restaurantFirst ? '給水タンクを比較する' : powerFirst ? '必要な容量から候補を絞る' : '比較候補を見る';
  const checks = note.checks.map((item) => `<li>${esc(item)}</li>`).join('');
  const mustHave = note.mustHave.map((item) => `<span class="pill orange">${esc(item)}</span>`).join('');
  const body = `<section class="hero">
    <p class="eyebrow">${esc(note.audience)}向け比較</p>
    <h1>${esc(displayHeading)}</h1>
    <p class="lead">${esc(nurseryFirst ? '園児の非常食は、食事形態ごとに分け、原材料と調理に必要な水を確認します。職員分は別に数えます。' : page.slug==='water-food-stock' ? '成人1人1日あたり水3L・食料3食が計画の目安です。配布用は小分け、共用は大容量で、購入数と費用を比べます。' : introduction)}</p>${['hoikuen-bousai','office-bichiku','emergency-food-office','water-food-stock'].includes(page.slug) ? purchaseExamples(products,page.slug) : ''}
    <div class="hero-meta">
      <span class="pill navy">対象施設: ${esc(note.audience)}</span>
      <span class="pill navy">想定災害: ${esc(note.disasters.join('・'))}</span>
      <span class="pill orange">比較候補数: ${products.length}件</span>
      ${ownProducts.length < 8 ? '<span class="pill">関連候補を含む</span>' : ''}
      <span class="pill">最終更新: ${esc(updatedDate())}</span>
    </div>
    <div class="hero-actions">
      <a class="button orange" href="${nurseryFirst ? '#nursery-stock-list' : quantityFirst ? '#quantity' : '#comparison'}">${nurseryFirst ? '備蓄リストを確認する' : esc(primaryAction)}</a>
      <a class="button secondary" href="${page.slug === 'toilet-office' ? '#purchase-units' : nurseryFirst ? '#comparison' : restaurantFirst ? '#quantity' : quantityFirst ? '#comparison' : '#conclusion'}">${page.slug === 'toilet-office' ? '人数別の購入例を見る' : nurseryFirst ? '非常食の候補を比較する' : restaurantFirst ? '断水時の確認事項を見る' : quantityFirst ? '商品候補を先に見る' : '選び方を確認する'}</a>
    </div>
    ${page.slug === 'hoikuen-bousai' ? `${nurseryCandidateLinks(products)}\n    ` : ''}<nav class="jump-nav" aria-label="ページ内目次">
      <span>このページの流れ</span>
      <a class="chip" href="#conclusion">結論</a>
      <a class="chip" href="#quantity">${nurseryFirst ? '園児の食数を数える' : powerFirst ? '必要容量' : '必要数量'}</a>
      <a class="chip" href="#comparison">比較表</a>
      <a class="chip" href="#products">商品カード</a>
      <a class="chip" href="#faq">FAQ</a>
    </nav>
  </section>${nurseryFirst ? `\n  ${nurseryStockList(products)}` : ''}
  <section class="section two" id="conclusion">
    <article class="card"><p class="eyebrow">このページの結論</p><h2>${esc(note.conclusion)}</h2><p>${esc(note.avoid)}</p></article>
    <article class="card"><p class="eyebrow">まず揃えるべきもの</p><div class="chip-row">${mustHave}</div></article>
  </section>${page.slug === 'toilet-office' ? `\n  ${quantityEstimateSection(page.slug)}${toiletPurchasePlans(products,note)}` : foodFirst ? `\n  ${quantityEstimateSection(page.slug)}${comparisonTable(products,note)}${quickPicks(products,note)}` : ''}
  ${powerFirst ? `${powerEstimateSection()}${quickPicks(products, note)}${comparisonTable(products, note)}` : nurseryFirst || restaurantFirst ? comparisonTable(products, note) : ''}
  ${powerFirst ? '' : `<section class="section decision-strip flow" aria-label="購入までの流れ">
    <div><strong>${page.slug === 'hoikuen-bousai' ? '園児の人数と食事回数' : '人数と日数を決める'}</strong><span>${page.slug === 'hoikuen-bousai' ? 'ミルク・離乳食・幼児食を分けて数える' : page.slug === 'toilet-office' ? '職員・来客の人数から必要回数を確認' : foodFirst ? '職員・来客の人数から必要食数を確認' : '下の目安計算で必要量を出す'}</span></div>
    <div><strong>${page.slug === 'hoikuen-bousai' ? '食べられる食品を確認' : '比較表で候補を絞る'}</strong><span>${page.slug === 'hoikuen-bousai' ? '対象年齢・原材料・準備方法を照合' : '価格、回数、保存年数で見る'}</span></div>
    <div><strong>商品カードで確認</strong><span>向き不向きと注意点を見る</span></div>
    <div><strong>販売ページで揃える</strong><span>最新の価格と在庫を確認して購入</span></div>
  </section>`}
  <section class="section two">
    <article class="card"><h2>選び方</h2><ul class="checklist">${checks}</ul></article>
    ${page.slug === 'office-bichiku' ? '<article class="card"><h2>買い方を先に決める</h2><ol class="steps"><li><strong>従業員ごとに配る</strong><span>1人用セットは必要人数分を確認</span></li><li><strong>共有備蓄にする</strong><span>水・食料は人数と日数から箱数を確認</span></li><li><strong>不足品を足す</strong><span>トイレ、防寒、給水用品を個別に補充</span></li></ol></article>' : page.slug === 'hoikuen-bousai' ? '<article class="card"><h2>保存年数より先に、食べ方を確認</h2><ol class="steps"><li><strong>水・熱源が必要か</strong><span>調理できない場合の食品を分けて用意</span></li><li><strong>配るまでの時間と手順</strong><span>戻し時間、食器、職員の手数を確認</span></li><li><strong>1袋の内容と配布量</strong><span>園児1人の1食分とは限らないため、食事形態ごとに確認</span></li></ol></article>' : page.slug === 'emergency-food-office' ? `<article class="card"><h2>このページで比べるもの</h2><p>非常食セットの食数、保存年数、調理方法を比べます。保存水を含む全体量は早見表で確認してください。</p><a class="small-button" href="${siteUrl}/pages/office-stockpile-quantity.html">人数別の備蓄量を見る</a></article>` : '<article class="card"><h2>おすすめ分類</h2><ol class="steps"><li>レビュー件数があるもの</li><li>必要量が読み取りやすいもの</li><li>保管期限・容量・回数が明記されているもの</li></ol></article>'}
  </section>
  ${powerFirst || foodFirst || page.slug === 'toilet-office' ? '' : quantityEstimateSection(page.slug)}
  ${purchaseDecisionGuide(page.slug)}
  ${page.slug === 'toilet-office' ? '' : toiletPurchasePlans(products,note)}
  ${marketSnapshotSection(products, note)}
  ${sourceSection(page.slug)}
  ${!foodFirst && ['toilet-office', 'office-bichiku', 'blackout-power', 'water-food-stock', 'emergency-food-office'].includes(page.slug) ? quickPicks(products, note) : ''}
  ${powerFirst || foodFirst || nurseryFirst || restaurantFirst ? '' : comparisonTable(products, note)}
  ${restaurantFirst ? '' : `<section class="section" id="products"><div class="section-title"><div><p class="eyebrow">商品カード</p><h2>${page.slug === 'hoikuen-bousai' ? '用途と購入前の確認事項を見る' : '上位候補の向き・注意点を見る'}</h2></div><p class="notice">${page.slug === 'hoikuen-bousai' ? '対象年齢・原材料・使い方を販売ページで確認してください' : '比較表から上位6件を詳しく掲載'}</p></div><div class="product-list">${productCards(products.slice(0, 6), note)}</div></section>`}
  ${stockCheckSection(page.slug)}
  <section class="section card"><h2>注意点</h2><p>${esc(requiredNotice)}</p><p>このページの数量計算は目安です。実際には建物の規模、滞在人数、地域リスク、保管場所、自治体や業界ルールに合わせて調整してください。</p><p class="ad-note">このサイトは楽天アフィリエイトを利用しています。リンク先で購入された場合、サイト運営者に成果報酬が発生することがあります。</p></section>
  ${faqSection(note)}
  ${relatedLinks(note.related)}
  ${structuredData(
    webPageJsonLd(displayHeading, description, canonical, sourceUrlsFor(page.slug)),
    breadcrumbJsonLd([{ name: displayHeading, url: canonical }]),
    faqJsonLd(faqItems(note)),
    itemListJsonLd(products, canonical),
    productJsonLd(products)
  )}`;
  return layout(pageSeoTitle(page), body, description, canonical, { crumbs: [displayHeading], ogImage: products.find((product) => product.image)?.image || '', waterProducts: restaurantFirst });
}

function waterOutagePurchaseChecks() {
  return `<section class="section" id="water-outage-checks" aria-labelledby="water-outage-checks-title">
    <p class="eyebrow">このページの結論</p><h2 id="water-outage-checks-title">断水対策は、水・容器・衛生用品を分けて備える</h2>
    <p>保存水は飲むための水、給水タンクは水を受け取り運ぶための容器です。簡易トイレは排泄処理、衛生用品は使う対象に合わせて選びます。どれか一つで代わりになるものではありません。職員や利用者の人数だけでなく、施設で止まる作業と、運搬・保管する場所も確認してください。</p>
    <p>1人1日3Lは飲用・簡単な調理の目安です。厨房の洗浄や清掃用水、湯せん、食品・食器を洗う水まで含めた量ではありません。店舗で使う水は作業ごとに分けて計画してください。</p>
    <div class="grid">
      <article class="card"><h3>飲用・簡単な調理</h3><p>保存水の総量、容器のサイズ、保存期間を確認。水が必要な非常食は、戻すための水も確認します。</p><a class="button" href="${siteUrl}/pages/water-food-stock.html#comparison">保存水・非常食を比較する</a></article>
      <article class="card"><h3>手洗い・清掃</h3><p>手指用と物品用、本体と詰替用を分けます。洗浄に使う水と、廃棄物を回収する袋なども別に確認してください。</p><a class="button" href="${siteUrl}/pages/restaurant-dansui.html#restaurant-purpose-hygiene">衛生用品の用途を確認する</a></article>
      <article class="card"><h3>使えないトイレ</h3><p>人数×日数×1日5回を目安に、処理袋・凝固剤・防臭袋の内訳と購入点数を照合します。建物の設備状況も管理者に確認してください。</p><a class="button" href="${siteUrl}/pages/toilet-office.html#comparison">必要回数と袋の構成を比較する</a></article>
      <article class="card"><h3>給水所からの運搬</h3><p>給水容器の容量と販売個数、満水時の重さを確認。飲用可否、コック、洗浄方法と、階段などの運搬経路も確認します。</p><a class="button" href="${siteUrl}/pages/restaurant-dansui.html#comparison">給水タンクの容量・個数を比較する</a></article>
    </div>
    <p class="notice">飲食店の営業可否は用品だけで判断せず、設備と衛生条件を施設管理者や保健所などに確認してください。</p>
    <p class="notice">確認資料: <a href="https://www.maff.go.jp/j/zyukyu/foodstock/imadoki/imadoki02_10.html">農林水産省・水の備蓄と用途</a> / <a href="https://www.mhlw.go.jp/stf/seisakunitsuite/bunya/0000212536_00004.html">厚生労働省・災害時の食中毒予防</a></p>
  </section>`;
}

function topicHtml(topic) {
  const canonical = `${siteUrl}/topics/${topic.slug}.html`;
  const description = topic.slug === 'water-outage' ? '事業所の断水対策を飲用・調理、手洗い・清掃、トイレ、給水容器に分けて確認。1人1日3Lの目安に含む用途、給水タンクと保存水の違い、運搬時の重さを整理し、用途ごとの商品比較へ進めます。' : `${topic.title}。${topic.lead} 事業所の人数と待機日数から、水、食料、簡易トイレ、停電対策用品の必要量と関連する比較ページを確認できます。`;
  const linkCards = topic.links.map((slug) => {
    const page = pageBySlug(slug);
    if (!page) return '';
    const note = pageNotes[slug] || {};
    const products = effectiveProducts(page, note, 8);
    return `<article class="card category-card">
      <p class="pill orange">${esc(note.disasters ? note.disasters.join('・') : '比較')}</p>
      <h3><a href="${siteUrl}/pages/${esc(slug)}.html">${esc(page.title)}</a></h3>
      <p>${esc(note.problem || page.keyword)}</p>
      <p class="count">比較候補: ${products.length}件</p>
    </article>`;
  }).join('');
  const mustHave = topic.mustHave.map((item) => `<span class="pill orange">${esc(item)}</span>`).join('');
  const chips = topic.chips.map((item) => `<span class="chip active">${esc(item)}</span>`).join('');
  const body = `<section class="hero">
    <p class="eyebrow">災害別ガイド</p>
    <h1>${esc(topic.title)}</h1>
    <p class="lead">${esc(topic.lead)}</p>
    <div class="hero-meta">${chips}</div>
    <div class="hero-actions">
      <a class="button orange" href="${topic.slug === 'water-outage' ? `${siteUrl}/pages/restaurant-dansui.html#comparison` : '#related'}">${topic.slug === 'water-outage' ? '給水タンクを比較する' : '比較ページを見る'}</a>
      <a class="button secondary" href="#quantity">人数別の目安を見る</a>
    </div>
  </section>
  ${topic.slug === 'water-outage' ? waterOutagePurchaseChecks() : `<section class="section two">
    <article class="card"><p class="eyebrow">この災害でまず揃えるもの</p><div class="chip-row">${mustHave}</div></article>
    <article class="card"><h2>見方</h2><ol class="steps"><li>人数と待機日数を決める</li><li>水・トイレ・食料・電源を分けて見る</li><li>関連する比較ページで商品候補を確認する</li></ol></article>
  </section>`}
  ${quantityEstimateSection()}
<section class="section card quantity-guide-promo"><div><p class="eyebrow">10・30・50・100人</p><h2>人数別の3日分・7日分を一覧で確認</h2><p>保存水、食料、簡易トイレ、毛布・保温シートの量を、人数ごとに見比べられます。</p></div><a class="button" href="${quantityGuideCanonical}">備蓄量早見表を見る</a></section>
  ${sourceSection(topic.slug)}
  <section class="section" id="related"><div class="section-title"><div><p class="eyebrow">関連する比較ページ</p><h2>用途別に詳しく比較する</h2></div></div><div class="grid">${linkCards}</div></section>
  ${stockCheckSection('')}
  ${faqSection(topic)}
  <section class="section card"><h2>注意点</h2><p>${esc(requiredNotice)}</p><p>${topic.slug === 'water-outage' ? '必要数量と今ある備蓄の差を確認し、保存期限、保管場所、購入単位を照合してください。' : 'このページは災害別の入口です。実際の商品比較は、関連する比較ページで価格、レビュー、容量、回数、保存年数を確認してください。'}</p></section>
  ${structuredData(
    webPageJsonLd(topic.title, description, canonical, sourceUrlsFor(topic.slug)),
    breadcrumbJsonLd([{ name: topic.title, url: canonical }]),
    faqJsonLd(faqItems(topic))
  )}`;
  return layout(topic.title, body, description, canonical, { crumbs: [topic.title] });
}

const totalProducts = data.pages.reduce((sum, page) => sum + effectiveProducts(page, pageNotes[page.slug] || {}, 8).length, 0);
const weakPages = data.pages.filter((page) => effectiveProducts(page, pageNotes[page.slug] || {}, 8).length < 8).length;

const categoryCards = categoryDefinitions.map(([title, slug, desc, chips]) => {
  const page = pageBySlug(slug);
  const note = pageNotes[slug] || {};
  const count = page ? effectiveProducts(page, note, 8).length : 0;
  const meta = slug === 'bcp-stockpile-checklist' ? '人数計算・印刷・CSV' : `比較候補: ${count}件`;
  return `<article class="card category-card" data-search-card>
    <div class="chip-row">${chips.map((chip) => `<span class="chip">${esc(chip)}</span>`).join('')}</div>
    <h3><a href="${siteUrl}/pages/${esc(slug)}.html">${esc(title)}</a></h3>
    <p>${esc(desc)}</p>
    <p class="count">${esc(meta)}</p>
  </article>`;
}).join('');

const popularCards = [
  ['まず見るべき比較', '小規模オフィス向け防災備蓄', 'office-bichiku'],
  ['トイレ不足を防ぐ', '事業所向け簡易トイレ', 'toilet-office'],
  ['停電に備える', '停電対策用品比較', 'blackout-power'],
  ['備蓄量を点検', '事業所防災備蓄チェックリスト', 'bcp-stockpile-checklist']
].map(([label, title, slug]) => {
  const page = pageBySlug(slug);
  const count = page ? effectiveProducts(page, pageNotes[slug] || {}, 8).length : 0;
  const meta = slug === 'bcp-stockpile-checklist' ? '人数計算・印刷・CSV' : `比較候補: ${count}件`;
  return `<article class="card popular-card"><p class="pill orange">${esc(label)}</p><h3><a href="${siteUrl}/pages/${esc(slug)}.html">${esc(title)}</a></h3><p class="notice">${esc(meta)}</p></article>`;
}).join('');

function firstProduct(slug, pattern) {
  const page = pageBySlug(slug);
  const products = effectiveProducts(page || { products: [] }, pageNotes[slug] || {}, 8);
  return products.find((product) => product.image && (!pattern || pattern.test(displayTitle(product))))
    || products.find((product) => product.image && (!pattern || pattern.test(rawTitle(product))))
    || products.find((product) => product.image)
    || null;
}

const heroProducts = [
  firstProduct('toilet-office', /トイレ|凝固|防臭/),
  firstProduct('blackout-power', /電源|Wh|ライト|ランタン/),
  firstProduct('water-food-stock', /保存水|非常食|アルファ米/)
].filter(Boolean);

const heroProductCards = heroProducts.map((product, index) => `<a class="hero-product" href="${esc(product.url)}" target="_blank" rel="nofollow sponsored noopener" ${productTrackingAttrs(product, 'トップ', index + 1)}>
  <img src="${esc(product.image)}" alt="${esc(displayTitle(product))}" loading="lazy">
  <span>${esc(displayTitle(product, 34))}</span>
</a>`).join('');

const showcaseProducts = [
  firstProduct('office-bichiku', /防災|備蓄|保存水|非常食/),
  firstProduct('toilet-office', /トイレ|凝固|防臭/),
  firstProduct('blackout-power', /電源|Wh|ライト|ランタン/)
].filter(Boolean);

const showcaseCards = showcaseProducts.map((product, index) => `<a class="showcase-card" href="${esc(product.url)}" target="_blank" rel="nofollow sponsored noopener" ${productTrackingAttrs(product, 'トップ', index + 1)}>
  <img src="${esc(product.image)}" alt="${esc(displayTitle(product))}" loading="lazy">
  <span>${esc(displayTitle(product, 38))}</span>
  <em>楽天で価格を見る</em>
</a>`).join('');

function starterCard(label, title, slug, product, body) {
  return `<article class="card starter-card" data-search-card>
    ${product?.image ? `<img src="${esc(product.image)}" alt="${esc(title)}" loading="lazy">` : '<div class="product-img placeholder" aria-hidden="true">比較</div>'}
    <div>
      <p class="pill orange">${esc(label)}</p>
      <h3><a href="${siteUrl}/pages/${esc(slug)}.html">${esc(title)}</a></h3>
      <p class="notice">${esc(body)}</p>
      <a class="small-button" href="${siteUrl}/pages/${esc(slug)}.html">候補を見る</a>
    </div>
  </article>`;
}

function laneCard(label, title, slug, product, body) {
  return `<article class="card lane-card" data-search-card>
    ${product?.image ? `<img src="${esc(product.image)}" alt="${esc(title)}" loading="lazy">` : '<div class="product-img placeholder" aria-hidden="true">候補</div>'}
    <div>
      <p class="eyebrow">${esc(label)}</p>
      <h3><a href="${siteUrl}/pages/${esc(slug)}.html">${esc(title)}</a></h3>
      <p class="notice">${esc(body)}</p>
    </div>
  </article>`;
}

const starterCards = [
  starterCard('まず不足しやすい', '簡易トイレ', 'toilet-office', firstProduct('toilet-office', /トイレ|凝固/), '断水後に買い足しが難しいため、人数と回数で先に確認。'),
  starterCard('停電が不安なら', 'ポータブル電源・ライト', 'blackout-power', firstProduct('blackout-power', /電源|Wh/), '通信、照明、受付端末など最低限使いたい機器から逆算。'),
  starterCard('帰れない日に備える', '保存水・非常食', 'water-food-stock', firstProduct('water-food-stock', /保存水|非常食/), '従業員と来客が残る前提で、日数と保管場所を確認。')
].join('');

const laneCards = [
  laneCard('発注前に見る', '簡易トイレの回数', 'toilet-office', firstProduct('toilet-office', /トイレ|凝固|防臭/), '人数分ではなく、1人1日あたりの回数で不足を見ます。'),
  laneCard('置き場所から見る', '保存水・非常食', 'water-food-stock', firstProduct('water-food-stock', /保存水|非常食|アルファ米/), '重さ、箱数、期限管理まで含めて確認します。'),
  laneCard('停電で止まるもの', 'ポータブル電源', 'blackout-power', firstProduct('blackout-power', /電源|Wh|リン酸鉄/), '照明、通信、受付端末など使う機器から容量を見ます。'),
  laneCard('施設別の注意', '保育園・介護施設', 'hoikuen-bousai', firstProduct('hoikuen-bousai', /子供|非常食|防災/), '子ども、利用者、職員を分けて備蓄を見ます。')
].join('');

function scenarioCard(title, slug, imageProduct, body) {
  return `<article class="card scenario-card" data-search-card>
    ${imageProduct?.image ? `<img src="${esc(imageProduct.image)}" alt="${esc(title)}" loading="lazy">` : '<div class="product-img placeholder" aria-hidden="true">備蓄</div>'}
    <div><p class="eyebrow">${esc(title)}</p><h3><a href="${siteUrl}/pages/${esc(slug)}.html">${esc(body)}</a></h3><p class="notice">必要なものを先に絞り込む</p></div>
  </article>`;
}

const scenarioCards = [
  scenarioCard('地震で社員が帰れない', 'earthquake-office', firstProduct('office-bichiku', /防災|備蓄|保存水/), '水・トイレ・食料をまとめて確認'),
  scenarioCard('台風で停電が心配', 'blackout-power', firstProduct('blackout-power', /電源|Wh|ランタン/), '電源・ライト・通信を比較'),
  scenarioCard('断水でトイレが使えない', 'toilet-office', firstProduct('toilet-office', /トイレ|凝固/), '簡易トイレの回数を確認'),
  scenarioCard('保育園・介護施設の備蓄', 'hoikuen-bousai', firstProduct('hoikuen-bousai', /子供|非常食|防災/), '利用者に合わせた備蓄を見る')
].join('');

const homeFaq = [
  {
    question: '会社の防災備蓄は何日分から考えればよいですか？',
    answer: 'まずは従業員、来客、施設利用者を含む最大人数を出し、待機を想定する日数を決めます。水は1人1日3L、食料は1人1日3食を一つの目安にし、保管場所や期限管理も含めて調整してください。'
  },
  {
    question: '事業所の簡易トイレは何回分を見ればよいですか？',
    answer: '1人1日5回を目安に、人数と待機日数を掛けて確認します。職員だけでなく、来客や利用者が残る可能性も含め、防臭袋、凝固剤、保管場所も確認してください。'
  },
  {
    question: '停電対策でポータブル電源を選ぶときの注意点は？',
    answer: '容量だけでなく、同時に使う機器の消費電力、必要な出力、充電方法を確認します。医療機器や介護機器への利用は、機器メーカーや施設管理者へ適合を確認してください。'
  }
];

const homeFaqHtml = `<section class="section faq home-faq"><h2>事業所の防災備蓄でよくある質問</h2>${homeFaq.map((item) => `<details><summary>${esc(item.question)}</summary><p>${esc(item.answer)}</p></details>`).join('')}</section>`;

const paidKitCanonical = `${siteUrl}/pages/${paidProduct.slug}.html`;
const paidKitPrice = Number(paidProduct.price || 0).toLocaleString('ja-JP');
const paidKitCheckoutAttrs = `data-paid-kit-checkout="true" data-product-name="${esc(paidProduct.name)}" data-product-price="${esc(paidProduct.price)}"`;
const paidKitFaq = [
  ['Excelが苦手でも使えますか？', '黄色の入力欄を中心に、事業所名、人数、備蓄日数、現在庫、候補商品の単価を順番に入力します。付属のPDFガイドで最初の操作を確認できます。'],
  ['数量の基準は変更できますか？', '水、食料、簡易トイレ、保温用品の初期値は計画づくりの目安です。施設の条件や自治体の方針に合わせて調整できます。'],
  ['自社で選んだ商品を登録できますか？', '商品名、規格、候補数量、単価、販売先URLを入力できます。価格、在庫、仕様は購入前に各販売ページで確認してください。'],
  ['どの環境で使えますか？', 'Microsoft Excel 2021またはMicrosoft 365のWindows版を推奨します。Googleスプレッドシート、Mac版Excel、スマートフォンでの動作は保証対象外です。'],
  ['複数拠点で使えますか？', '1事業者・1拠点の内部利用を想定しています。複数拠点での運用や再配布については、購入ページの利用条件を確認してください。']
];

function paidKitPageBody() {
  return `<div data-paid-kit-page data-product-name="${esc(paidProduct.name)}" data-product-price="${esc(paidProduct.price)}">
  <section class="kit-hero">
    <div>
      <p class="eyebrow">防災担当者向け Excelテンプレート</p>
      <h1>備蓄の不足数を、<br>購入予算まで整理。</h1>
      <p class="lead">人数・備蓄日数・現在庫を入力すると、保存水、非常食、簡易トイレ、保温用品の不足数と購入箱数を整理できます。商品候補と単価を入れれば、概算予算と購入申請の下書きまで同じ数字で確認できます。</p>
      <div class="plan-summary" id="planSummary" hidden><span>入力した条件</span><strong id="planSummaryText"></strong><small>この必要量を、現在庫と照合するところから始められます。</small></div>
      <div class="kit-price"><strong>${paidKitPrice}円</strong><span>税込・買い切り</span></div>
      <div class="kit-cta"><a class="button orange" href="${esc(paidProductCheckoutUrl)}" target="_blank" rel="noopener" ${paidKitCheckoutAttrs}>内容を確認して購入する</a><span class="notice">Excelファイル + PDF使い方ガイド</span></div>
      <p class="notice">推奨環境: Microsoft Excel 2021 / Microsoft 365 Windows版。数量は計画づくりの目安として調整してください。</p>
    </div>
    <figure class="kit-visual"><img src="${siteUrl}/assets/paid-kit/inventory-gap.png" alt="備蓄の必要量、有効在庫、不足量、必要箱数を並べたExcel画面"><figcaption>必要量と現在庫の差から、不足量と購入箱数を確認</figcaption></figure>
  </section>
  <section class="section" aria-labelledby="kit-results"><div class="section-title"><div><p class="eyebrow">入力後に分かること</p><h2 id="kit-results">発注前の数字を、ひとつのファイルにまとめる</h2></div></div>
    <div class="kit-outcomes">
      <div class="kit-outcome"><strong>不足数</strong><span>必要量と期限内在庫の差を確認</span></div>
      <div class="kit-outcome"><strong>購入箱数</strong><span>1箱あたり数量から発注単位を計算</span></div>
      <div class="kit-outcome"><strong>概算予算</strong><span>候補商品の数量と単価から集計</span></div>
      <div class="kit-outcome"><strong>申請の下書き</strong><span>人数・日数・不足分類・費用を文章化</span></div>
    </div>
  </section>
  <section class="section" aria-labelledby="kit-screens"><div class="section-title"><div><p class="eyebrow">実際の画面</p><h2 id="kit-screens">入力する場所と、確認する場所</h2></div></div>
    <div class="kit-gallery" data-paid-kit-section="paid-kit-screens">
      <figure class="kit-shot"><img src="${siteUrl}/assets/paid-kit/basic-input.png" alt="人数、備蓄日数、想定災害を入力する基本入力シート" loading="lazy"><figcaption>1. 人数・備蓄日数・想定災害を入力</figcaption></figure>
      <figure class="kit-shot"><img src="${siteUrl}/assets/paid-kit/inventory-gap.png" alt="必要量と有効在庫から不足量を表示する在庫ギャップシート" loading="lazy"><figcaption>2. 不足量と必要箱数を確認</figcaption></figure>
      <figure class="kit-shot"><img src="${siteUrl}/assets/paid-kit/inventory-ledger.png" alt="品目、保有箱数、保存期限、保管場所を記録する在庫台帳シート" loading="lazy"><figcaption>3. 現在庫・期限・保管場所を記録</figcaption></figure>
      <figure class="kit-shot"><img src="${siteUrl}/assets/paid-kit/order-candidates.png" alt="不足品の候補数量、単価、販売先、採用可否を整理する発注候補シート" loading="lazy"><figcaption>4. 発注候補と確認事項を整理</figcaption></figure>
      <figure class="kit-shot"><img src="${siteUrl}/assets/paid-kit/approval-summary.png" alt="想定人数、不足分類、概算費用、購入申請の下書きを表示する稟議要約シート" loading="lazy"><figcaption>5. 概算費用と申請文を確認</figcaption></figure>
      <figure class="kit-shot"><img src="${siteUrl}/assets/paid-kit/expiry-management.png" alt="品目別の保存期限、残日数、更新目安を管理する期限管理シート" loading="lazy"><figcaption>6. 保存期限と更新時期を管理</figcaption></figure>
    </div>
    <p class="notice">画面内の候補商品、単価、採用可否は利用者が入力します。商品データや価格はキットに含まれません。</p>
    <ol class="kit-sheet-list" aria-label="キットに含まれるシート">
      <li><strong>01 基本入力</strong>人数・日数・想定災害</li><li><strong>02 必要量算定</strong>水・食料・トイレ・保温用品</li><li><strong>03 在庫台帳</strong>箱数・期限・保管場所</li><li><strong>04 在庫ギャップ</strong>不足数・必要箱数</li><li><strong>05 発注候補</strong>単価・販売先・採用可否</li><li><strong>06 概算費用・稟議要約</strong>予算集計・申請文</li><li><strong>07 期限管理</strong>更新目安・残日数</li><li><strong>08 出典と確認</strong>算定根拠・確認先</li>
    </ol>
  </section>
  <section class="section" aria-labelledby="kit-flow"><div class="section-title"><div><p class="eyebrow">使う順番</p><h2 id="kit-flow">発注候補を決めるまでの5段階</h2></div></div>
    <ol class="kit-steps"><li>事業所名、人数、備蓄日数を入力</li><li>現在庫、箱数、期限、保管場所を入力</li><li>不足数と必要箱数を確認</li><li>候補商品、単価、販売先を入力</li><li>概算費用と申請文を確認</li></ol>
  </section>
  <section class="section two" aria-labelledby="kit-contents">
    <article class="card"><p class="eyebrow">納品内容</p><h2 id="kit-contents">ダウンロードできるファイル</h2><ul><li>備蓄算定・稟議キット（Excel形式）</li><li>使い方ガイド（PDF・4ページ）</li><li>20人・3日分の記入例</li><li>保存期限と保管場所の管理シート</li><li>公的資料の参照先一覧</li></ul></article>
    <article class="card"><p class="eyebrow">向いている担当者</p><h2>こんなときに使えます</h2><ul><li>備蓄品の不足数を確認したい</li><li>購入予算を上司へ説明したい</li><li>保管場所と保存期限を引き継ぎたい</li><li>商品候補を比較ページから選びたい</li></ul></article>
  </section>
  <section class="section kit-terms" aria-labelledby="kit-conditions">
    <article class="card" data-paid-kit-section="paid-kit-conditions"><p class="eyebrow">購入前の確認</p><h2 id="kit-conditions">対応環境と利用範囲</h2><ul><li>Microsoft Excel 2021 / Microsoft 365 Windows版を推奨</li><li>マクロは使用していません</li><li>1事業者・1拠点での内部利用を想定</li><li>Googleスプレッドシート、Mac版Excel、スマートフォンは動作保証外</li></ul></article>
    <article class="card"><p class="eyebrow">対象外</p><h2>別途確認が必要な内容</h2><ul><li>法令や行政基準への適合判定</li><li>医療機器・介護機器の電源設計</li><li>食品アレルギーや施設固有の運用判断</li><li>多拠点を一括管理するシステム</li></ul><p class="notice">デジタル商品の受け取り方法、返品・不具合時の対応、利用条件は購入ページで確認してください。</p></article>
  </section>
  <section class="section faq"><h2>購入前によくある質問</h2>${paidKitFaq.map(([q, a]) => `<details><summary>${esc(q)}</summary><p>${esc(a)}</p></details>`).join('')}</section>
  ${sourceSection('office-bichiku')}
  <section class="section card kit-final"><div><p class="eyebrow">販売価格 ${paidKitPrice}円（税込）</p><h2>不足数と購入予算を、同じ数字で確認する。</h2><p>ExcelファイルとPDF使い方ガイドを、決済完了後にダウンロードできます。</p></div><a class="button" href="${esc(paidProductCheckoutUrl)}" target="_blank" rel="noopener" ${paidKitCheckoutAttrs}>Excelキットを購入する</a></section>
  ${structuredData(
    webPageJsonLd(
      '会社の防災備蓄を算定するExcelテンプレート',
      '会社や施設の人数、備蓄日数、現在庫から、保存水、非常食、簡易トイレ、保温用品の不足数、購入箱数、概算予算、購入申請の下書きを整理できるExcelテンプレートです。',
      paidKitCanonical,
      sourceUrlsFor('office-bichiku')
    ),
    breadcrumbJsonLd([{ name: paidProduct.name, url: paidKitCanonical }]),
    faqJsonLd(paidKitFaq)
  )}
</div>`;
}

const paidKitHomePromo = paidProduct.published ? `<section class="section card kit-final"><div><p class="eyebrow">Excelで備蓄数を整理</p><h2>不足数・購入箱数・概算予算をまとめる</h2><p>人数と現在庫を入力し、発注前の数字を一つのファイルで確認できます。</p></div><a class="button" href="${paidKitCanonical}" data-paid-kit-offer="true" data-plan-path="${paidKitCanonical}">Excelキットを見る</a></section>` : '';

const indexBody = `<section class="home-hero">
  <div class="hero-main">
    <p class="hero-kicker">会社・店舗・施設の防災担当者へ</p>
    <h1>事業所の防災備蓄、<br><span>何を何日分そろえる？</span></h1>
    <p class="hero-sub">地震・台風・停電・断水に備える用品を、人数、待機日数、施設の使い方から比較できます。</p>
    <div class="hero-actions">
      <a class="button orange" href="#quantity">人数と日数から必要量を確認する</a>
      <a class="button secondary" href="${siteUrl}/pages/toilet-office.html">簡易トイレを比較する</a>
    </div>
    <nav class="hero-subroutes" aria-label="災害別の比較">
      <a href="${siteUrl}/pages/earthquake-office.html">地震対策</a>
      <a href="${siteUrl}/pages/blackout-power.html">台風・停電対策</a>
      <a href="${siteUrl}/pages/restaurant-dansui.html">店舗の断水対策</a>
    </nav>
    <div class="search-box search-compact"><input id="siteSearch" type="search" placeholder="地震、断水、停電、保育園、トイレなどで検索"><a class="button" href="#categories">探す</a></div>
    <div class="hero-stats" aria-label="掲載情報">
      <span><strong>${data.pages.length}</strong>比較ページ</span>
      <span><strong>${totalProducts}</strong>商品候補</span>
      <span><strong>${esc(updatedDate())}</strong>情報更新</span>
    </div>
  </div>
  <aside class="hero-shopping" aria-label="よく比較される備蓄候補">
    <div class="shopping-head"><strong>まず確認したい備蓄</strong><span>価格・在庫はリンク先で確認</span></div>
    <div class="showcase-grid">${showcaseCards}</div>
    <div class="shopping-checks" aria-label="商品ごとの確認項目">
      <div><strong>トイレ</strong><span>人数 × 回数</span></div>
      <div><strong>電源</strong><span>Wh × 出力</span></div>
      <div><strong>食品・水</strong><span>人数 × 日数</span></div>
    </div>
  </aside>
</section>
<section class="section decision-strip" aria-label="購入前の確認順">
  <div><strong>まず人数を出す</strong><span>従業員、来客、利用者を分けて最大人数を見る</span></div>
  <div><strong>止まる設備を決める</strong><span>水、電気、トイレ、交通のどれが止まるかを見る</span></div>
  <div><strong>商品の条件を比べる</strong><span>容量、回数、保存年数、レビュー件数を確認する</span></div>
</section>
<section class="section route-board">
  <article class="desk-note">
    <h2>災害別に、最初の候補を絞る</h2>
    <p>地震、台風、停電、断水では、先に見る商品が変わります。まず場面を選ぶと、簡易トイレ、保存水、非常食、電源を探しやすくなります。</p>
    <small>価格、在庫、レビュー、仕様は変わります。購入前に販売ページで最新情報を確認してください。</small>
  </article>
  <div class="route-tiles">
    <a class="route-tile" href="${siteUrl}/pages/earthquake-office.html">${firstProduct('office-bichiku', /防災|備蓄|保存水/)?.image ? `<img src="${esc(firstProduct('office-bichiku', /防災|備蓄|保存水/).image)}" alt="地震対策用品" loading="lazy">` : ''}<span><strong>地震で帰れない</strong><span>水、食料、トイレ、待機用品を見る</span></span></a>
    <a class="route-tile" href="${siteUrl}/pages/blackout-power.html">${firstProduct('blackout-power', /電源|Wh|ランタン/)?.image ? `<img src="${esc(firstProduct('blackout-power', /電源|Wh|ランタン/).image)}" alt="停電対策用品" loading="lazy">` : ''}<span><strong>停電で止まる</strong><span>照明、通信、充電、電源容量を見る</span></span></a>
    <a class="route-tile" href="${siteUrl}/pages/toilet-office.html">${firstProduct('toilet-office', /トイレ|凝固/)?.image ? `<img src="${esc(firstProduct('toilet-office', /トイレ|凝固/).image)}" alt="簡易トイレ" loading="lazy">` : ''}<span><strong>断水で困る</strong><span>トイレ回数、手洗い、衛生用品を見る</span></span></a>
    <a class="route-tile" href="${siteUrl}/pages/restaurant-dansui.html">${firstProduct('restaurant-dansui', /給水|タンク|消毒|トイレ/)?.image ? `<img src="${esc(firstProduct('restaurant-dansui', /給水|タンク|消毒|トイレ/).image)}" alt="飲食店の断水対策" loading="lazy">` : ''}<span><strong>店舗で水が止まる</strong><span>厨房、トイレ、手指衛生を分ける</span></span></a>
  </div>
</section>
<section class="section split-proof">
  <article>
    <h2>セットだけで選ぶと、足りないものが見えにくい</h2>
    <p>防災セットは入口として便利です。ただし事業所では、人数に対してトイレ回数が足りない、保存水が重すぎて置けない、停電時に使う機器の出力が合わない、というズレが起きます。</p>
  </article>
  <div class="proof-list">
    <div><strong>簡易トイレ</strong><span>人数ではなく、1人1日あたりの回数で見る</span></div>
    <div><strong>保存水・非常食</strong><span>日数、箱数、期限管理、アレルギーを確認</span></div>
    <div><strong>ポータブル電源</strong><span>Whと出力、使う機器、充電方法を見る</span></div>
  </div>
</section>
<section class="section">
  <h2>まず見る比較</h2>
  <div class="starter-grid">${starterCards}</div>
</section>
<section class="section check-strip">
  <div><strong>会社</strong><span>従業員と来客を分けて、水、食料、トイレを確認。</span></div>
  <div><strong>店舗</strong><span>断水時の厨房、手洗い、トイレ、衛生用品を確認。</span></div>
  <div><strong><a href="${siteUrl}/pages/hoikuen-bousai.html">保育園の非常食</a></strong><span>園児用と職員用を分け、食数・原材料・調理方法を確認。</span></div>
  <div><strong>介護施設</strong><span>停電時の照明、通信、電源、利用者対応を確認。</span></div>
</section>
${quantityEstimateSection()}
<section class="section card quantity-guide-promo"><div><p class="eyebrow">10・30・50・100人</p><h2>人数別の3日分・7日分を一覧で確認</h2><p>保存水、食料、簡易トイレ、毛布・保温シートの量を、人数ごとに見比べられます。</p></div><a class="button" href="${siteUrl}/pages/office-stockpile-quantity.html">備蓄量早見表を見る</a></section>
${paidKitHomePromo}
${sourceSection('home')}
<section class="section" id="disasters">
  <h2>災害別に見る</h2>
  <div class="chip-row">
    <a id="地震" class="chip active" href="${siteUrl}/topics/earthquake.html">地震</a>
    <a id="台風" class="chip active" href="${siteUrl}/topics/typhoon.html">台風</a>
    <a id="停電" class="chip active" href="${siteUrl}/topics/power-outage.html">停電</a>
    <a id="断水" class="chip active" href="${siteUrl}/topics/water-outage.html">断水</a>
    <a id="帰宅困難者" class="chip active" href="${siteUrl}/topics/commuter-stranding.html">帰宅困難者</a>
  </div>
</section>
<section class="section" id="popular"><h2>迷ったらここから見る</h2><div class="grid">${popularCards}</div></section>
<section class="section" id="categories"><div class="section-title"><div><h2>用途・災害・施設別に探す</h2></div><p class="notice">検索窓で絞り込みできます</p></div><div class="grid">${categoryCards}</div></section>
${homeFaqHtml}
<section class="section card final-note"><h2>購入前の確認</h2><p>商品名だけではなく、人数、待機日数、用途、容量、回数、保存年数、レビュー件数を合わせて確認してください。条件に合うものが見つからない場合は、用途が近い備蓄品もあわせて確認してください。</p><p>${esc(requiredNotice)}</p><p class="ad-note">このサイトは楽天アフィリエイトを利用しています。価格・在庫・レビューは変動するため、購入前にリンク先で最新情報を確認してください。</p></section>
${structuredData(
  websiteJsonLd(),
  webPageJsonLd(
    '事業所の防災備蓄は何を何日分？会社・店舗向け用品比較',
    '会社、店舗、保育園、介護施設、飲食店の防災備蓄を、人数と待機日数から確認。地震、台風、停電、断水に備える簡易トイレ、保存水、非常食、ポータブル電源を比較できます。',
    `${siteUrl}/`,
    sourceUrlsFor('home')
  ),
  itemListJsonLd(showcaseProducts, `${siteUrl}/`),
  productJsonLd(showcaseProducts),
  faqJsonLd(homeFaq.map((item) => [item.question, item.answer]))
)}`;

const quantityGuideCanonical = `${siteUrl}/pages/office-stockpile-quantity.html`;
const quantityGuideTitle = '会社の防災備蓄量を計算｜人数別早見表・在庫差引・発注予算';
const quantityGuideDescription = '会社の防災備蓄は何人分・何日分必要？水・非常食・簡易トイレの必要量を計算し、在庫を差し引いた購入個数と概算予算を確認。10・30・50・100人の3日分・7日分の早見表、商品の内容量・価格の確認先も掲載しています。';
const quantityGuideFaq = [
  ['会社の防災備蓄量はどう計算しますか？', '対象人数×待機日数×1人1日あたりの量で計算します。成人向けの計画では水3L、食料3食、簡易トイレ5回を目安にし、毛布・保温シートは日数に関係なく1人1枚を出発点にします。まず3日分を確認し、施設条件に応じて日数を調整してください。購入量は必要量から期限内で使える在庫を差し引いて決めます。園児や個別食は別に計画してください。'],
  ['30人分の保存水はどれくらい必要ですか？', '1人1日3Lを目安にすると、30人では3日分で270L、7日分で630Lです。保管場所と持ち運びやすさもあわせて確認します。'],
  ['50人分の簡易トイレは何回分ですか？', '1人1日5回を目安にすると、50人では3日分で750回、7日分で1,750回です。凝固剤、処理袋、防臭袋の数も確認してください。'],
  ['毛布や保温シートは日数分必要ですか？', 'この早見表では1人1枚を出発点にしています。季節、建物の断熱性、夜間待機の有無に合わせて追加を検討してください。'],
  ['備蓄の在庫がある場合、購入箱数と予算はどう計算しますか？', '必要量から期限内で使える在庫を引き、不足量を1箱の内容量で割って端数を切り上げます。30人・3日分の水270Lに対し、在庫30L、1箱12Lなら追加は20箱です。1箱1,800円と仮定した概算は36,000円（送料別）です。実際の内容量・価格を販売ページで確認して計算してください。']
];
const quantityRows = [
  [10, 90, 90, 150, 10, 210, 210, 350],
  [30, 270, 270, 450, 30, 630, 630, 1050],
  [50, 450, 450, 750, 50, 1050, 1050, 1750],
  [100, 900, 900, 1500, 100, 2100, 2100, 3500]
];
const quantityTableRows = quantityRows.map(([people, water3, food3, toilet3, warm, water7, food7, toilet7]) => `<tr><th scope="row">${people}人</th><td>${water3.toLocaleString('ja-JP')}L</td><td>${food3.toLocaleString('ja-JP')}食</td><td>${toilet3.toLocaleString('ja-JP')}回</td><td>${warm.toLocaleString('ja-JP')}枚</td><td>${water7.toLocaleString('ja-JP')}L</td><td>${food7.toLocaleString('ja-JP')}食</td><td>${toilet7.toLocaleString('ja-JP')}回</td></tr>`).join('');

const quantityCandidates = {
  water: procurementCandidates(pageBySlug('water-food-stock')?.products || [], 'water'),
  food: procurementCandidates(pageBySlug('emergency-food-office')?.products || [], 'food'),
  toilet: procurementCandidates(pageBySlug('toilet-office')?.products || [], 'toilet')
};
function quantityCandidateChoice(kind) {
  const candidates = quantityCandidates[kind] || [];
  if (!candidates.length) return '';
  const unitLabel=(product,quantity)=>`1Lあたり約${Math.ceil(product.price/quantity).toLocaleString('ja-JP')}円`;
  const options=candidates.map(({product,quantity,unit})=>`<option value="${esc(product.itemCode)}" data-candidate-pack="${quantity}" data-candidate-price="${product.price}">${kind==='water' ? unitLabel(product,quantity)+' / ' : ''}${esc(displayTitle(product,36))} / ${quantity}${unit}・${esc(displayPrice(product))}</option>`).join('');
  const previews=candidates.map(({product,quantity,unit},index)=>`<article class="procurement-candidate" data-procurement-candidate="${esc(product.itemCode)}" hidden>${product.image ? `<img src="${esc(product.image)}" width="80" height="80" alt="${esc(displayTitle(product))}" loading="lazy">` : ''}<div><h4>${esc(displayTitle(product))}</h4><p>${esc(product.shopName || '楽天市場')} / 1販売単位 ${quantity}${unit}<br>掲載価格 ${esc(displayPrice(product))}（送料別）${kind==='water' ? `<br><span data-water-unit-price>${unitLabel(product,quantity)}（送料別）</span>` : ''}</p><p><strong data-candidate-summary aria-live="polite">購入個数と概算額を確認してください。</strong></p><a class="button" href="${esc(product.url)}" target="_blank" rel="nofollow sponsored noopener" ${productTrackingAttrs(product,'人数別備蓄量 '+kind,index+1)}>楽天で確認する</a></div></article>`).join('');
  return `<div class="procurement-choice"><label for="${kind}Candidate">内容量・掲載価格を計算に使う<select id="${kind}Candidate" data-procurement-select aria-controls="${kind}Candidates"><option value="">候補を選ぶ / 手入力する</option>${options}</select></label><div id="${kind}Candidates">${previews}</div><p class="notice">${kind==='water' ? '単価は掲載価格÷総容量の目安（1円未満切り上げ・送料別）です。' : ''}セット内容・到着時の保存期限・送料・納期・購入上限を販売ページで確認してください。手入力した内容量・価格でも計算できます。</p></div>`;
}
const quantityProductGroups = [
  {
    slug: 'water-food-stock',
    heading: '保存水・非常食',
    intro: '保存年数だけでなく、1箱の水量・食数、箱サイズ、アレルギー表示を確認してください。',
    products: [...quantityCandidates.water, ...quantityCandidates.food].map(candidate=>candidate.product)
  },
  {
    slug: 'toilet-office',
    heading: '簡易トイレ',
    intro: '必要回数に対して、凝固剤、処理袋、防臭袋がそろうかを確認してください。',
    products: quantityCandidates.toilet.map(candidate=>candidate.product)
  },
  {
    slug: 'office-bichiku',
    heading: '事業所向け備蓄セット',
    intro: 'セットに含まれる水・食料・トイレの量を人数分に換算し、不足品を別に補います。',
    products: (pageBySlug('office-bichiku')?.products || []).filter((product) => product.productType === 'disaster-set').slice(0, 2)
  }
];
const quantitySeenProducts = new Set();
const quantityGuideProducts = quantityProductGroups.flatMap((group) => group.products).filter((product) => {
  const key = product.itemCode || product.url;
  if (!key || quantitySeenProducts.has(key)) return false;
  quantitySeenProducts.add(key);
  return true;
});
const quantityRenderedProducts = new Set();
const quantityProductSections = quantityProductGroups.map((group) => {
  const note = { ...(pageNotes[group.slug] || {}), slug: group.slug, title: group.heading };
  const products = group.products.filter((product) => {
    const key = product.itemCode || product.url;
    if (!key || quantityRenderedProducts.has(key)) return false;
    quantityRenderedProducts.add(key);
    return true;
  });
  return `<section class="quantity-product-group"><div class="section-title"><div><h3>${esc(group.heading)}</h3><p>${esc(group.intro)}</p></div><a class="small-button" href="${siteUrl}/pages/${group.slug}.html">全候補を比較</a></div><div class="product-list quantity-product-list">${productCards(products, note)}</div></section>`;
}).join('');

const quantityCalculationMethod = `<section class="section" id="calculation-method" aria-labelledby="calculation-method-heading">
  <h2 id="calculation-method-heading">会社の防災備蓄量の計算方法</h2>
  <p>必要量は「対象人数 × 待機日数 × 1人1日あたりの量」で計算します。対象人数には従業員・職員に加え、施設内で待機する想定の来客・利用者を含めます。拠点や勤務帯ごとの人数を確認し、同じ人を二重に数えないようにしてください。</p>
  <div class="compare-scroll"><table class="compare-table"><caption>成人30人が3日間待機する場合の計算例</caption><thead><tr><th scope="col">品目</th><th scope="col">計算式の目安</th><th scope="col">30人・3日分</th></tr></thead><tbody>
    <tr><th scope="row">保存水</th><td>対象人数 × 日数 × 3L</td><td>30 × 3 × 3L = 270L</td></tr>
    <tr><th scope="row">食料</th><td>対象人数 × 日数 × 3食</td><td>30 × 3 × 3食 = 270食</td></tr>
    <tr><th scope="row">簡易トイレ</th><td>対象人数 × 日数 × 5回</td><td>30 × 3 × 5回 = 450回</td></tr>
    <tr><th scope="row">毛布・保温シート</th><td>対象人数 × 1枚</td><td>30 × 1枚 = 30枚</td></tr>
  </tbody></table></div>
  <p>毛布・保温シートは日数倍にせず、季節や待機場所に合わせて追加を検討します。水と食料は成人向けの計画の目安です。園児の飲水量・食数、ミルク、離乳食、個別食は施設の計画に合わせて別に数えてください。</p>
  <p>内閣府の<a href="https://www.bousai.go.jp/jishin/kitakukonnan/pdf/kitakukonnan_guideline.pdf" target="_blank" rel="noopener">帰宅困難者ガイドライン（参考資料2）</a>を水・主食・毛布の目安に、<a href="https://www.bousai.go.jp/taisaku/hinanjo/pdf/1605hinanjo_toilet_guideline.pdf" target="_blank" rel="noopener">トイレ確保・管理ガイドライン</a>の使用回数を参考にしています。事業所ごとの必要量や義務を断定するものではありません。</p>
  <p>来客が待機する場合は、その想定人数も対象人数に含めます。来客数を含めて計算した後に、同じ分を一律10%でも上乗せすると二重計上になります。受入方針や混雑時の人数に合わせて調整してください。</p>
  <p><strong>必要量がそのまま購入量とは限りません。</strong>期限内で使える在庫を引き、不足量を1箱の内容量で割って端数を切り上げます。例として水270Lに対し在庫30L、1箱12Lなら不足240L、購入は20箱です。箱の内容量は販売ページで確認してください。</p>
  <a class="small-button" href="#quantity">自社の人数で必要量を計算</a>
</section>`;
const quantityGuideBody = `<section class="hero">
  <p class="eyebrow">会社・店舗・施設の数量早見表</p>
  <h1>会社の防災備蓄量を計算する</h1>
  <p class="lead">人数・日数から水、食料、簡易トイレの目安を計算し、使える在庫を引いて買い足す個数と予算を確認できます。10・30・50・100人の3日分・7日分の早見表も掲載。来客や施設利用者が残る場合は人数に加えてください。</p>
  <div class="hero-actions"><a class="button orange" href="#quantity">自社の人数で計算する</a><a class="button secondary" href="#quantity-table">人数別の早見表を見る</a></div>
</section>
<section class="section card"><p class="eyebrow">このページの結論</p><h2>まず3日分を出発点に、人数と保管場所の両方で確認します</h2><p>水は1人1日3L、食料は1人1日3食、簡易トイレは1人1日5回、毛布または保温シートは1人1枚を目安に計算しています。7日分は物流やライフラインの復旧に時間がかかる場合の比較用です。施設条件や自治体の方針に合わせて調整してください。</p></section>
${quantityEstimateSection('office-stockpile-quantity')}
${purchaseExamples([...quantityCandidates.water,...quantityCandidates.food].map(c=>c.product),'office-stockpile-quantity')}
<style>
  #quantity .estimate-action{display:flex;align-items:center;min-height:44px;font-size:16px}
  #quantity .order-jump:not([hidden]){display:block;white-space:pre-line;min-height:48px;font-size:16px;font-weight:700;line-height:1.5;padding:6px 0;color:#005c59;text-decoration:underline;text-underline-offset:3px;overflow-wrap:anywhere}
  #quantity .order-jump[hidden]{display:none}
  #order-plan article{scroll-margin-top:96px}
  #order-plan .water-choice{display:flex;align-items:center;gap:8px;min-height:44px;cursor:pointer}
  #order-plan .water-choice input{width:20px;height:20px;min-height:20px;accent-color:#005c59}
  #order-plan article:has(.water-choice input:checked){background:#edf7f5;box-shadow:inset 3px 0 #005c59}
  #order-plan article:has(.water-choice){padding-inline:8px}
  html{scroll-behavior:auto}
  #procurement .procurement-choice{margin:0 0 20px}
  #procurement .procurement-choice label{display:block;font-size:16px;font-weight:700}
  #procurement select{display:block;width:100%;min-width:0;max-width:100%;min-height:48px;margin-top:8px;padding:10px;border:1px solid var(--rule-2);background:#fff;color:var(--ink);font:inherit;overflow:hidden;text-overflow:ellipsis}
  #procurement .procurement-candidate:not([hidden]){display:grid;grid-template-columns:80px minmax(0,1fr);gap:16px;margin:16px 0}
  #procurement .procurement-candidate img{width:80px;height:80px;object-fit:contain;background:#fff}
  #procurement .procurement-candidate h4{margin:0;font-size:18px;line-height:1.6}
  #procurement .procurement-candidate p{margin:8px 0;font-size:16px}
  #procurement .procurement-candidate .button{min-height:48px;font-size:16px;padding:10px 12px}
  @media(max-width:420px){#procurement .procurement-candidate:not([hidden]){grid-template-columns:1fr}#procurement .procurement-candidate .button{width:100%}}
</style>
<section class="section card" id="procurement" aria-labelledby="procurement-heading">
  <h2 id="procurement-heading">在庫を引いて、買い足す個数と予算を確認</h2>
  <p>上で計算した必要量から、期限内で使える在庫だけを差し引きます。掲載候補を選ぶと、内容量と参考価格から買い足す個数を計算できます。別の商品は「1箱・1セットの内容量」と「その販売単位の税込価格」を入力してください。水と食料が混在するセットの価格を二重に入力しないでください。</p>
  <p><a href="#products">候補商品の内容量・価格を確認する</a></p>
  ${[
    ['water','保存水','L','例：2L × 6本なら12','0.001'],
    ['food','非常食','食','例：50食入りなら50','1'],
    ['toilet','簡易トイレ','回分','例：100回分なら100','1'],
    ['blankets','毛布・保温シート','枚','例：10枚入りなら10','1']
  ].map(([key,label,unit,example,step]) => `<div class="procurement-row" id="procurement-${key}" data-procurement="${key}" data-unit="${unit}">
    <h3>${label}</h3>${quantityCandidateChoice(key)}<div class="calc-grid">
      <label for="${key}Stock">使える在庫（${unit}）<input class="calc-input" id="${key}Stock" data-stock type="number" min="0" max="100000000" step="${step}" value="0"></label>
      <label for="${key}Pack">販売単位の内容量（${unit}）<input class="calc-input" id="${key}Pack" data-pack type="number" min="${step}" max="100000000" step="${step}" placeholder="${example}"></label>
      <label for="${key}Price">販売単位の税込価格（円）<input class="calc-input" id="${key}Price" data-price type="number" min="0" max="100000000" step="1" placeholder="販売ページの価格"></label>
    </div><div class="procurement-result" aria-live="polite"><span>必要量 <strong data-required>上の人数から計算</strong></span><span>不足量 <strong data-missing>在庫から計算</strong></span><span>購入数量 <strong data-packages>内容量を入力</strong></span><span>概算金額 <strong data-cost>価格を確認</strong></span></div><p class="notice" data-procurement-note>内容量と税込価格を確認してください。</p>
  </div>`).join('')}
  <p class="procurement-total" id="procurementTotal" aria-live="polite">内容量と税込価格を入力すると、概算予算を計算できます。</p>
  <p class="notice">送料・クーポン・ポイント還元は含みません。価格と販売単位は購入前に再確認してください。トイレは凝固剤と処理袋がそろう回数、食料は配れる食数で数えます。調理用の追加水、衛生用品、電源などの費用は別に見積もってください。</p>
  <noscript><p>自動計算にはJavaScriptが必要です。不足量＝必要量−使用できる在庫、購入数量＝不足量÷販売単位の内容量（端数切り上げ）、概算金額＝購入数量×税込価格です。</p></noscript>
</section>
${quantityCalculationMethod}
<section class="section" id="quantity-table"><div class="section-title"><div><p class="eyebrow">人数別</p><h2>3日分・7日分の備蓄量</h2></div><p class="notice">横にスクロールして比較できます</p></div>
  <div class="compare-scroll"><table class="compare-table"><thead><tr><th rowspan="2">人数</th><th colspan="4">3日分</th><th colspan="3">7日分</th></tr><tr><th>保存水</th><th>食料</th><th>簡易トイレ</th><th>毛布・保温</th><th>保存水</th><th>食料</th><th>簡易トイレ</th></tr></thead><tbody>${quantityTableRows}</tbody></table></div>
  <p class="notice">数値は購入量を決めるための目安です。箱数、1箱あたりの本数・食数・回数は販売ページで確認してください。</p>
  <h3>30人・3日分を箱数にすると？</h3>
  <p>水270Lは、2L入り6本（12L）の箱なら23箱で276L。食料270食は50食入りなら6箱で300食、トイレ450回分は100回分入りなら5セットで500回分になります。販売単位を仮定した計算例で、特定の商品内容を保証するものではありません。</p>
  <p>発注前に、期限内で使用できる在庫を差し引いて不足量を数えてください。箱の寸法、保管場所の耐荷重、送料、納期も確認します。水270Lだけでも約270kgになり、容器や箱の重さが加わります。</p>
</section>
<section class="section"><div class="section-title"><div><p class="eyebrow">次に比較</p><h2>必要量が分かったら、箱数と仕様を確認</h2></div></div><div class="grid">
  <article class="card"><h3>保存水・非常食</h3><p>水量、食数、保存年数、アレルギー表示、箱サイズを確認します。</p><a class="small-button" href="${siteUrl}/pages/water-food-stock.html">保存水・非常食を比較</a></article>
  <article class="card"><h3>簡易トイレ</h3><p>必要回数に対して、凝固剤、処理袋、防臭袋が足りるかを確認します。</p><a class="small-button" href="${siteUrl}/pages/toilet-office.html">簡易トイレを比較</a></article>
  <article class="card"><h3>事業所向け備蓄セット</h3><p>セット内容を人数分に換算し、不足する水・食料・トイレを分けて確認します。</p><a class="small-button" href="${siteUrl}/pages/office-bichiku.html">備蓄セットを比較</a></article>
</div></section>
<section class="section quantity-products" id="products"><div class="section-title"><div><p class="eyebrow">商品を確認</p><h2>必要量と、商品の入数・仕様を照らす</h2><p>早見表の数量を、1箱あたりの水量・食数・回数と照らして確認してください。</p></div><p class="notice">価格・在庫・仕様は楽天市場で最終確認</p></div>${quantityProductSections}</section>
<section class="section" aria-labelledby="stockpile-scenario-heading"><h2 id="stockpile-scenario-heading">待機日数と置き場所を確認する</h2><p>拠点の災害計画に合わせて、待機する人数・期間と、備蓄を取り出せる場所を確認してください。</p><ul class="checklist"><li><a href="${siteUrl}/topics/earthquake.html">地震で水・トイレが使えない場合の備え</a></li><li><a href="${siteUrl}/topics/typhoon.html">台風・大雨で停電や浸水が想定される場合の備え</a></li><li><a href="${siteUrl}/topics/commuter-stranding.html">従業員が帰宅できない場合の備え</a></li></ul></section>
${sourceSection('home')}
<section class="section faq" id="faq"><h2>よくある質問</h2>${quantityGuideFaq.map(([q, a]) => `<details><summary>${esc(q)}</summary><p>${esc(a)}</p></details>`).join('')}</section>
${structuredData(
  webPageJsonLd(quantityGuideTitle, quantityGuideDescription, quantityGuideCanonical, sourceUrlsFor('home')),
  breadcrumbJsonLd([{ name: '会社の防災備蓄量早見表', url: quantityGuideCanonical }]),
  itemListJsonLd(quantityGuideProducts, quantityGuideCanonical),
  productJsonLd(quantityGuideProducts),
  faqJsonLd(quantityGuideFaq)
)}`;
const policyCanonical = `${siteUrl}/site-policy.html`;
const policyBody = `<nav class="breadcrumbs" aria-label="パンくず"><a href="${siteUrl}/">ホーム</a><span>›</span><span>サイト情報・広告掲載・プライバシー</span></nav>
<section class="hero"><p class="eyebrow">サイトについて</p><h1>サイト情報・広告掲載・プライバシー</h1><p class="lead">事業所防災ナビの掲載内容、広告リンク、アクセス解析で取り扱う情報を記載します。</p></section>
<section class="section two">
  <article class="card"><h2>サイト情報</h2><dl class="spec-grid"><div><span>サイト名</span><strong>事業所防災ナビ</strong></div><div><span>編集主体</span><strong>事業所防災ナビ編集部</strong></div><div><span>サイトURL</span><strong>${siteUrl}/</strong></div><div><span>更新日</span><strong>2026年7月23日</strong></div></dl></article>
  <article class="card"><h2>掲載情報について</h2><p>当サイトは、事業所向け防災用品を比較しやすくするための情報サイトです。価格、在庫、レビュー、商品仕様は変動する場合があります。購入前に必ず販売ページで最新情報を確認してください。</p><p>医療機器、介護機器、食品アレルギー、施設運用に関わる備蓄については、メーカー、専門業者、施設管理者に確認してください。</p></article>
</section>
<section class="section card"><h2>広告リンクについて</h2><p>当サイトは楽天アフィリエイトとAmazonアソシエイトを利用しています。リンクを経由して商品が購入された場合、当サイトが紹介料を受け取ることがあります。リンク先の商品価格に紹介料が加算されるものではありません。掲載順や分類は、価格、レビュー件数、商品情報の明確さ、事業所用途との一致度などをもとに整理しています。</p><p>${esc(amazonDisclosure)}</p><p>比較表と商品カードに表示する価格・レビューは楽天市場の情報です。Amazonの価格・送料・販売元・セット内容は、Amazonの販売ページで確認してください。</p></section>
<section class="section card"><h2>選定と更新</h2><p>商品名、価格、レビュー、容量、回数、保存年数など、販売ページから確認できる情報を比較項目として整理しています。対象人数や備蓄日数を読み取れない商品は、上位候補として扱わず、確認が必要な候補として分けます。商品情報は定期取得時に更新し、表示条件に合わない商品は掲載順を見直します。</p></section>
<section class="section card"><h2>アクセス解析とCookie</h2><p>当サイトはGoogle Analytics 4を利用しています。Google AnalyticsはCookieを使い、閲覧ページ、利用端末やブラウザの種類、概略の地域、サイト内の操作、外部の商品ページへのクリックなどを計測します。Cookieにはブラウザを区別するためのクライアントIDが保存されます。計測データは、閲覧傾向と情報の見つけやすさを確認するために利用します。当サイトには、氏名やメールアドレスを入力するフォームはありません。Googleによるデータの取り扱いは、Googleの規約とプライバシーポリシーに基づきます。</p><p><a href="https://policies.google.com/technologies/partner-sites?hl=ja" target="_blank" rel="noopener">Googleが収集した情報の利用</a> / <a href="https://policies.google.com/privacy?hl=ja" target="_blank" rel="noopener">Google プライバシーポリシー</a> / <a href="https://tools.google.com/dlpage/gaoptout?hl=ja" target="_blank" rel="noopener">Google Analytics オプトアウト</a></p></section>
${structuredData(webPageJsonLd('サイト情報・広告掲載・プライバシー', '事業所防災ナビの掲載内容、楽天アフィリエイトを含む広告リンク、Google Analytics 4によるアクセス解析、Cookieの取り扱い、掲載情報の確認事項を記載しています。', policyCanonical))}`;

function writeGenerated(file, content) {
  fs.writeFileSync(file, String(content).replace(/[ \t]+$/gm, ''));
}

writeGenerated(path.join(dist, 'index.html'), layout(
  '事業所の防災備蓄は何を何日分？会社・店舗向け用品比較',
  indexBody,
  '会社、店舗、保育園、介護施設、飲食店の防災備蓄を、人数と待機日数から確認。地震、台風、停電、断水に備える簡易トイレ、保存水、非常食、ポータブル電源を比較できます。',
  `${siteUrl}/`,
  { ogImage: showcaseProducts.find((product) => product.image)?.image || '' }
));
writeGenerated(path.join(dist, 'site-policy.html'), layout(
  'サイト情報・広告掲載・プライバシー',
  policyBody,
  '事業所防災ナビの掲載内容、楽天アフィリエイトを含む広告リンク、Google Analytics 4によるアクセス解析、Cookieの取り扱い、掲載情報の確認事項を記載しています。',
  policyCanonical,
  { hideAffiliateDisclosure: true, hideShare: true }
));
writeGenerated(path.join(dist, 'CNAME'), 'jigyousho-bousai.com\n');
writeGenerated(path.join(dist, 'google2ec9ab5d0fbf2c67.html'), 'google-site-verification: google2ec9ab5d0fbf2c67.html\n');
fs.mkdirSync(path.join(dist, 'pages'), { recursive: true });
writeGenerated(path.join(dist, 'pages', 'office-stockpile-quantity.html'), layout(
  quantityGuideTitle,
  quantityGuideBody,
  quantityGuideDescription,
  quantityGuideCanonical,
  { crumbs: ['会社の防災備蓄量早見表'] }
));
for (const page of data.pages) {
  writeGenerated(path.join(dist, 'pages', page.slug + '.html'), pageHtml(page));
}
fs.mkdirSync(path.join(dist, 'downloads'), { recursive: true });
writeGenerated(path.join(dist, 'downloads', 'jigyousho-bousai-checklist.csv'), stockpileChecklistCsv());
if (paidProductEnabled) {
  writeGenerated(path.join(dist, 'pages', `${paidProduct.slug}.html`), layout(
    '会社の防災備蓄を算定するExcelテンプレート',
    paidKitPageBody(),
    '会社や施設の人数、備蓄日数、現在庫から、保存水、非常食、簡易トイレ、保温用品の不足数、購入箱数、概算予算、購入申請の下書きを整理できるExcelテンプレートです。',
    paidKitCanonical,
    {
      crumbs: [paidProduct.name],
      hideAffiliateDisclosure: true,
      ogImage: `${siteUrl}/assets/paid-kit/inventory-gap.png`,
      robots: paidProduct.published ? '' : 'noindex,nofollow'
    }
  ));
}
fs.mkdirSync(path.join(dist, 'topics'), { recursive: true });
for (const topic of topicPages) {
  writeGenerated(path.join(dist, 'topics', topic.slug + '.html'), topicHtml(topic));
}
const urls = [
  `${siteUrl}/`,
  policyCanonical,
  quantityGuideCanonical,
  ...data.pages.map((page) => `${siteUrl}/pages/${page.slug}.html`),
  ...(paidProduct.published ? [paidKitCanonical] : []),
  ...topicPages.map((topic) => `${siteUrl}/topics/${topic.slug}.html`)
];
const sitemapLastmod = new Date(contentUpdatedIso).toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' });
const sitemapXml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.map((url) => `<url><loc>${url}</loc><lastmod>${sitemapLastmod}</lastmod></url>`).join('')}</urlset>\n`;
writeGenerated(path.join(dist, 'sitemap.xml'), sitemapXml);
const llmsText = [
  '# 事業所防災ナビ',
  '',
  '> 会社、店舗、保育園、介護施設などの防災担当者が、地震、台風、停電、断水、帰宅困難者対策の備蓄品を人数・日数・用途別に比較するための情報サイトです。',
  '',
  '## 最初に見るページ',
  '',
  `- [事業所防災ナビ](${siteUrl}/): 必要数量の目安、災害別導線、主要比較ページの入口`,
  `- [事業所防災備蓄チェックリスト](${siteUrl}/pages/bcp-stockpile-checklist.html): 水、食料、簡易トイレ、電源、衛生、防寒の確認項目`,
  '',
  `- [会社の防災備蓄量早見表](${quantityGuideCanonical}): 10人、30人、50人、100人の3日分・7日分を一覧で確認`,
  '## 商品比較',
  '',
  ...data.pages.map((page) => `- [${page.title}](${siteUrl}/pages/${page.slug}.html)`),
  ...(paidProduct.published ? [`- [${paidProduct.name}](${paidKitCanonical}): 人数、備蓄日数、現在庫から不足数、購入箱数、概算予算を整理するExcelキット`] : []),
  '',
  '## 災害別',
  '',
  ...topicPages.map((topic) => `- [${topic.title}](${siteUrl}/topics/${topic.slug}.html): ${topic.lead}`),
  '',
  '## 数量の目安',
  '',
  '- 保存水: 1人1日3Lを計画時の目安として表示',
  '- 食料: 1人1日3食を計画時の目安として表示',
  '- 簡易トイレ: 1人1日5回を計画時の目安として表示',
  '- 保温シートまたは毛布: 1人1枚を計画時の目安として表示',
  '- 実際の必要量は、施設条件、地域リスク、利用者構成、自治体や業界の方針に合わせて調整してください。',
  '',
  '## 商品情報について',
  '',
  '- 商品比較には、商品名、画像、価格、レビュー、容量・回数、保存年数、用途など、ページ上に表示している情報だけを使用しています。',
  '- 価格、在庫、レビュー、商品仕様は変動します。購入前に販売ページで最新情報を確認してください。',
  '- 医療機器、介護機器、食品アレルギー、施設運用に関わる判断は、メーカー、専門業者、施設管理者へ確認してください。',
  '',
  '## 運営情報',
  '',
  `- [運営情報・広告掲載・プライバシー](${siteUrl}/site-policy.html)`,
  `- [XMLサイトマップ](${siteUrl}/sitemap.xml)`,
  ''
].join('\n');
writeGenerated(path.join(dist, 'llms.txt'), llmsText);
writeGenerated(path.join(dist, `${indexNow.key}.txt`), `${indexNow.key}\n`);
writeGenerated(path.join(dist, 'robots.txt'), `User-agent: OAI-SearchBot\nAllow: /\n\nUser-agent: ChatGPT-User\nAllow: /\n\nUser-agent: *\nAllow: /\n\nSitemap: ${siteUrl}/sitemap.xml\n`);
const generatedFiles = [];
function collectGeneratedFiles(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const absolutePath = path.join(directory, entry.name);
    if (entry.isDirectory()) collectGeneratedFiles(absolutePath);
    else if (entry.name !== 'deploy-status.json') generatedFiles.push(absolutePath);
  }
}
collectGeneratedFiles(dist);
const contentHash = crypto.createHash('sha256');
for (const file of generatedFiles.sort()) {
  contentHash.update(path.relative(dist, file).split(path.sep).join('/'));
  contentHash.update('\0');
  contentHash.update(fs.readFileSync(file));
  contentHash.update('\0');
}
writeGenerated(path.join(dist, 'deploy-status.json'), `${JSON.stringify({
  buildId: contentHash.digest('hex'),
  sitemapSha256: crypto.createHash('sha256').update(sitemapXml).digest('hex')
}, null, 2)}\n`);
console.log('built', dist);
