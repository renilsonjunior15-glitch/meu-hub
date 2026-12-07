// Robô diário do Meu Hub (roda no GitHub Actions, Node 20, sem dependências).
// 1. Abre a carteira (apps/carteira.bin) com a chave do hub (secret HUB_KEY).
// 2. Busca cotações (Yahoo Finance), Ibovespa, CDI e IPCA (Banco Central).
// 3. Se houver credenciais do Meu Pluggy, busca contas, lançamentos, faturas e investimentos (Open Finance).
// 4. Calcula custo médio, resultado e comparação com CDI, Ibovespa e IPCA.
// 5. Grava apps/dados.bin criptografado (só o hub, com o seu PIN, consegue ler).
import { readFile, writeFile } from 'node:fs/promises';

const subtle = globalThis.crypto.subtle;
const env = process.env;
const avisos = [];
const hoje = new Date();
const iso = (d) => new Date(d.getTime() - 3 * 3600e3).toISOString().slice(0, 10); // data em Brasília
const HOJE = iso(hoje);
const addDias = (s, n) => { const d = new Date(s + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const r2 = (x) => x == null || !isFinite(x) ? null : Math.round(x * 100) / 100;
const r4 = (x) => x == null || !isFinite(x) ? null : Math.round(x * 10000) / 10000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Erros viram anotações do GitHub (aparecem no resumo da execução, sem precisar abrir o log)
const falha = (msg) => { console.log('::error::' + String(msg).replace(/\r?\n/g, '%0A')); process.exit(1); };
process.on('unhandledRejection', (e) => falha('Erro: ' + (e && e.stack || e)));
process.on('uncaughtException', (e) => falha('Erro: ' + (e && e.stack || e)));

/* ---------------- cripto (mesmo formato do hub: sal|iv|hmac|aes-cbc) ---------------- */
const KEY = Buffer.from(env.HUB_KEY || '', 'base64');
if (KEY.length !== 64) falha('HUB_KEY ausente ou inválida (precisa ter 64 bytes em base64). Recebido: ' + (env.HUB_KEY ? env.HUB_KEY.trim().length + ' caracteres = ' + KEY.length + ' bytes' : 'nada (o secret HUB_KEY não existe neste repositório)'));
async function decrypt(u8) {
  const iv = u8.subarray(16, 32), mac = u8.subarray(32, 64), ct = u8.subarray(64);
  const mk = await subtle.importKey('raw', KEY.subarray(32), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  const ok = await subtle.verify('HMAC', mk, mac, Buffer.concat([iv, ct]));
  if (!ok) throw new Error('HUB_KEY não abre a carteira (PIN diferente?)');
  const ek = await subtle.importKey('raw', KEY.subarray(0, 32), 'AES-CBC', false, ['decrypt']);
  return Buffer.from(await subtle.decrypt({ name: 'AES-CBC', iv }, ek, ct)).toString('utf8');
}
async function encrypt(text, salt) {
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const ek = await subtle.importKey('raw', KEY.subarray(0, 32), 'AES-CBC', false, ['encrypt']);
  const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-CBC', iv }, ek, Buffer.from(text, 'utf8')));
  const mk = await subtle.importKey('raw', KEY.subarray(32), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await subtle.sign('HMAC', mk, Buffer.concat([iv, ct])));
  return Buffer.concat([salt, iv, mac, ct]);
}

/* ---------------- HTTP ---------------- */
async function getJSON(url, opts = {}, tentativas = 3) {
  let ultimo;
  for (let i = 0; i < tentativas; i++) {
    try {
      const r = await fetch(url, { ...opts, headers: { 'user-agent': 'Mozilla/5.0 (meu-hub)', accept: 'application/json', ...(opts.headers || {}) } });
      if (r.ok) return await r.json();
      let det = '';
      try { det = (await r.text()).slice(0, 200).replace(/"?(apiKey|clientSecret)"?\s*:\s*"[^"]*"/gi, '$1:***'); } catch {}
      ultimo = new Error(`HTTP ${r.status} em ${url.split('?')[0]}` + (det ? ' — ' + det : ''));
      if (r.status < 500 && r.status !== 429) break;
    } catch (e) { ultimo = e; }
    await sleep(1500 * (i + 1));
  }
  throw ultimo;
}

/* ---------------- mercado ---------------- */
async function historico(simbolo, desde) {
  const p1 = Math.floor(new Date(desde + 'T00:00:00Z').getTime() / 1000);
  const p2 = Math.floor(Date.now() / 1000) + 86400;
  const path = `/v8/finance/chart/${encodeURIComponent(simbolo)}?period1=${p1}&period2=${p2}&interval=1d&events=div`;
  let j;
  try { j = await getJSON('https://query1.finance.yahoo.com' + path); }
  catch { j = await getJSON('https://query2.finance.yahoo.com' + path); }
  const res = j.chart && j.chart.result && j.chart.result[0];
  if (!res) throw new Error('sem dados para ' + simbolo);
  const ts = res.timestamp || [], cl = (res.indicators.quote[0] || {}).close || [];
  const fech = [];
  ts.forEach((t, i) => { if (cl[i] != null) fech.push([iso(new Date(t * 1000)), cl[i]]); });
  // remove duplicatas de data (fica a última)
  const m = new Map(fech); const serie = [...m.entries()].sort((a, b) => a[0] < b[0] ? -1 : 1);
  const divs = res.events && res.events.dividends ? Object.values(res.events.dividends).map((d) => [iso(new Date(d.date * 1000)), d.amount]) : [];
  return { serie, preco: res.meta.regularMarketPrice, nome: res.meta.longName || res.meta.shortName || simbolo, max52: res.meta.fiftyTwoWeekHigh, divs };
}
function precoEm(serie, data) { // último fechamento até a data
  let v = null; for (const [d, p] of serie) { if (d <= data) v = p; else break; } return v;
}
const brData = (s) => { const [d, m, a] = s.split('/'); return `${a}-${m}-${d}`; };
const fmtBr = (s) => s.split('-').reverse().join('/');
async function sgs(serie, desde) {
  const j = await getJSON(`https://api.bcb.gov.br/dados/serie/bcdata.sgs.${serie}/dados?formato=json&dataInicial=${fmtBr(desde)}&dataFinal=${fmtBr(HOJE)}`);
  return j.map((x) => [brData(x.data), parseFloat(x.valor)]);
}
function cdiFator(cdi, de, ate, mult = 1) { // rende nos dias úteis com de <= dia < ate
  let f = 1; for (const [d, v] of cdi) { if (d >= de && d < ate) f *= 1 + (v / 100) * mult; } return f;
}
function ipcaFator(ipca, de, ate) { // proporcional aos dias de cada mês; meses ainda não divulgados contam 0
  let f = 1;
  for (const [d, v] of ipca) {
    const ini = d, fim = nextMonth(d);
    const a = ini > de ? ini : de, b = fim < ate ? fim : ate;
    if (b <= a) continue;
    const diasMes = (Date.parse(fim) - Date.parse(ini)) / 864e5, dias = (Date.parse(b) - Date.parse(a)) / 864e5;
    f *= Math.pow(1 + v / 100, dias / diasMes);
  }
  return f;
}
function nextMonth(d) { const [a, m] = d.split('-').map(Number); return m === 12 ? `${a + 1}-01-01` : `${a}-${String(m + 1).padStart(2, '0')}-01`; }

/* ---------------- Open Finance (Meu Pluggy) ---------------- */
const CATEG = {
  'Groceries': 'Mercado', 'Supermarket': 'Mercado', 'Restaurants': 'Restaurantes', 'Eating out': 'Restaurantes', 'Food delivery': 'Delivery',
  'Transfers': 'Transferências', 'Transfer - PIX': 'Pix', 'Same person transfer': 'Transferência entre contas', 'Transfer - TED': 'TED', 'Transfer - Bank slip': 'Boleto',
  'Credit card payment': 'Pagamento de fatura', 'Salary': 'Salário', 'Income': 'Renda', 'Retirement': 'Aposentadoria', 'Investments': 'Investimentos',
  'Fixed income': 'Renda fixa', 'Variable income': 'Renda variável', 'Proceeds interests and dividends': 'Proventos', 'Interests charged': 'Juros',
  'Shopping': 'Compras', 'Online shopping': 'Compras online', 'Clothing': 'Roupas', 'Electronics': 'Eletrônicos', 'Gas stations': 'Combustível',
  'Taxi and ride-hailing': 'Transporte (app)', 'Public transportation': 'Transporte público', 'Transportation': 'Transporte', 'Parking': 'Estacionamento',
  'Pharmacy': 'Farmácia', 'Health': 'Saúde', 'Hospital clinics and labs': 'Saúde', 'Dentist': 'Dentista', 'Telecommunications': 'Telefone e internet',
  'Internet': 'Internet', 'Mobile': 'Celular', 'Electricity': 'Energia', 'Water': 'Água', 'Rent': 'Aluguel', 'Housing': 'Moradia', 'Utilities': 'Contas da casa',
  'Education': 'Educação', 'School': 'Escola', 'Leisure': 'Lazer', 'Entertainment': 'Lazer', 'Streaming': 'Streaming', 'Digital services': 'Serviços digitais',
  'Bank fees': 'Tarifas bancárias', 'Taxes': 'Impostos', 'Tax on financial operations': 'IOF', 'Insurance': 'Seguros', 'Loans': 'Empréstimos',
  'Travel': 'Viagem', 'Gym and fitness centers': 'Academia', 'Pets': 'Pets', 'Donations': 'Doações', 'Services': 'Serviços', 'Withdrawal': 'Saque', 'Bets': 'Apostas'
};
async function openFinance() {
  const limpa = (v) => (v || '').replace(/[\s​-‍﻿"']/g, '');
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  // Client ID: secret PLUGGY_CLIENT_ID (se for um UUID válido) ou "pluggy_client_id" da carteira
  let id = limpa(env.PLUGGY_CLIENT_ID);
  if (!UUID.test(id)) id = limpa(cart.pluggy_client_id);
  const sec = limpa(env.PLUGGY_CLIENT_SECRET);
  // IDs das conexões: secret PLUGGY_ITEMS ou, se não existir, "pluggy_items" da carteira (criptografada)
  const items = (env.PLUGGY_ITEMS || (cart.pluggy_items || []).join(',')).split(/[\s,;]+/).filter(Boolean);
  if (!id || !sec || !items.length) return null;
  const BASE = 'https://api.pluggy.ai';
  let auth;
  try {
    auth = await getJSON(BASE + '/auth', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ clientId: id, clientSecret: sec }) }, 2);
  } catch (e) {
    throw new Error(e.message + ` [clientId: ${id.length} caracteres, secret: ${sec.length} caracteres, começa com "${sec.slice(0, 10)}"]`);
  }
  const H = { headers: { 'X-API-KEY': auth.apiKey } };
  const out = { bancos: [], contas: [], transacoes: [], faturas: [], investimentos: [] };
  const de = addDias(HOJE, -90);
  for (const itemId of items) {
    let banco = 'Banco';
    try {
      const it = await getJSON(`${BASE}/items/${itemId}`, H, 2);
      banco = (it.connector && it.connector.name) || banco;
      const contas = (await getJSON(`${BASE}/accounts?itemId=${itemId}`, H, 2)).results || [];
      // Conexões via MeuPluggy: o nome real do banco vem das contas
      if (/meu ?pluggy/i.test(banco)) {
        const nomes = contas.map((c) => `${c.name || ''} ${c.marketingName || ''}`).join(' ');
        const conhecidos = [[/\bnu\b|nubank|nu pagamentos/i, 'Nubank'], [/santander/i, 'Santander'], [/ita[uú]/i, 'Itaú'], [/bradesco/i, 'Bradesco'], [/banco do brasil|\bbb\b/i, 'Banco do Brasil'], [/caixa/i, 'Caixa'], [/inter\b/i, 'Inter'], [/c6/i, 'C6 Bank'], [/picpay/i, 'PicPay'], [/mercado ?pago/i, 'Mercado Pago'], [/xp\b/i, 'XP'], [/btg/i, 'BTG']];
        const achado = conhecidos.find(([re]) => re.test(nomes));
        banco = achado ? achado[1] : ((contas[0] && (contas[0].name || '').split(/[-–(]/)[0].trim()) || banco);
      }
      out.bancos.push({ banco, status: it.status, execucao: it.executionStatus, atualizado_em: it.lastUpdatedAt || it.updatedAt || null });
      if (it.status && !['UPDATED', 'UPDATING'].includes(it.status)) avisos.push(`Open Finance: ${banco} está "${it.status}". Pode ser preciso renovar a autorização no Meu Pluggy.`);
      for (const c of contas) {
        const cartao = c.type === 'CREDIT';
        out.contas.push({
          banco, id: c.id, nome: c.marketingName || c.name, tipo: cartao ? 'Cartão de crédito' : (c.subtype === 'SAVINGS_ACCOUNT' ? 'Poupança' : 'Conta corrente'),
          saldo: r2(c.balance), limite: c.creditData ? r2(c.creditData.creditLimit) : null, disponivel: c.creditData ? r2(c.creditData.availableCreditLimit) : null,
          vencimento: c.creditData ? c.creditData.balanceDueDate || null : null, fechamento: c.creditData ? c.creditData.balanceCloseDate || null : null
        });
        let url = `${BASE}/v2/transactions?accountId=${c.id}&dateFrom=${de}&dateTo=${HOJE}`;
        for (let p = 0; url && p < 60; p++) {
          const pg = await getJSON(url, H, 2);
          for (const t of pg.results || []) {
            const cm = t.creditCardMetadata || {};
            // conta: negativo = saída; cartão: positivo = compra. Aqui: negativo = saída sempre.
            const valor = cartao ? -t.amount : t.amount;
            out.transacoes.push({
              data: (t.date || '').slice(0, 10), descricao: t.description, valor: r2(valor), categoria: CATEG[t.category] || t.category || 'Outros',
              categoria_original: t.category || null, banco, conta: c.marketingName || c.name, cartao, pendente: t.status === 'PENDING',
              parcelas: cm.totalInstallments || null, parcela: cm.installmentNumber || null
            });
          }
          url = pg.next ? `${BASE}/v2/transactions${pg.next.startsWith('?') ? '' : '?'}${pg.next}&dateFrom=${de}&dateTo=${HOJE}` : null;
        }
        if (cartao) {
          try {
            const bills = (await getJSON(`${BASE}/bills?accountId=${c.id}`, H, 2)).results || [];
            bills.slice(-6).forEach((b) => out.faturas.push({ banco, conta: c.marketingName || c.name, fechamento: (b.billClosingDate || '').slice(0, 10) || null, vencimento: (b.dueDate || '').slice(0, 10), total: r2(b.totalAmount) }));
          } catch (e) { avisos.push(`Faturas de ${banco}: ${e.message}`); }
        }
      }
      try {
        const inv = (await getJSON(`${BASE}/investments?itemId=${itemId}`, H, 2)).results || [];
        inv.forEach((v) => out.investimentos.push({ banco, nome: v.name, codigo: v.code || null, tipo: v.type, subtipo: v.subtype || null, qtd: v.quantity ?? null, valor: r2(v.balance ?? v.value ?? v.amount), valor_original: r2(v.amountOriginal ?? null), rendimento: r2(v.amountProfit ?? null) }));
      } catch (e) { avisos.push(`Investimentos de ${banco}: ${e.message}`); }
    } catch (e) { avisos.push(`Open Finance (${banco}): ${e.message}`); }
  }
  out.transacoes.sort((a, b) => (a.data < b.data ? 1 : -1));
  return out;
}

/* ---------------- principal ---------------- */
const cartBin = await readFile('apps/carteira.bin');
const salt = cartBin.subarray(0, 16);
const cart = JSON.parse(await decrypt(cartBin));

let of = null;
try { of = await openFinance(); } catch (e) { avisos.push('Open Finance: ' + e.message); }

// ---------- compras e vendas detectadas pelo banco ----------
// Compara a quantidade de cada ação/FII que o banco informa com a soma dos lotes da carteira.
// A diferença vira um lote novo; o preço sai do débito "Compra de Renda Variável" (ou crédito "Venda") do extrato.
const novosLotes = [];
(function sincronizarComBanco() {
  if (!of || !of.investimentos || !of.bancos.length || !of.bancos.every((b) => b.status === 'UPDATED')) return;
  const acoes = of.investimentos.filter((v) => v.tipo === 'EQUITY' && v.qtd != null);
  if (!acoes.length) return; // banco não mandou as posições hoje: não mexe em nada
  const TIPO = { REAL_ESTATE_FUND: 'FII', STOCK: 'Ação', ETF: 'ETF', BDR: 'BDR' };
  const noBanco = {};
  for (const v of acoes) {
    const t = String(v.codigo || v.nome || '').trim().toUpperCase();
    if (!/^[A-Z]{4}\d{1,2}[A-Z]?$/.test(t)) continue;
    const x = noBanco[t] || (noBanco[t] = { qtd: 0, valor: 0, subtipo: v.subtipo });
    x.qtd += Number(v.qtd) || 0; x.valor += Number(v.valor) || 0;
  }
  const naCart = {}, tipoCart = {};
  for (const l of cart.lotes) { naCart[l.ativo] = (naCart[l.ativo] || 0) + l.qtd; tipoCart[l.ativo] = l.tipo; }
  const ultima = cart.lotes.reduce((m, l) => (l.data > m ? l.data : m), '0000-00-00');
  const usados = new Set(cart.lotes.map((l) => l.origem_id).filter(Boolean));
  const movs = of.transacoes.filter((t) => !t.cartao && /(compra|venda) de renda vari/i.test(t.descricao || '') && t.data > ultima)
    .map((t) => ({ data: t.data, valor: Math.abs(t.valor), venda: /venda/i.test(t.descricao), id: t.data + '|' + t.valor }))
    .filter((m) => !usados.has(m.id));
  const difs = [];
  for (const t of new Set([...Object.keys(noBanco), ...Object.keys(naCart)])) {
    const b = noBanco[t], q = (b ? b.qtd : 0) - (naCart[t] || 0);
    if (Math.abs(q) < 0.000001) continue;
    if (!b) { avisos.push(`${t} está na carteira mas o banco não mostra mais. Se vendeu, me avise; não mexi.`); continue; }
    difs.push({ ativo: t, qtd: r4(q), preco_banco: b.qtd ? b.valor / b.qtd : null, subtipo: b.subtipo });
  }
  for (const d of difs) {
    const cands = movs.filter((m) => !m.usado && m.venda === d.qtd < 0);
    let m = null;
    if (difs.length === 1 && cands.length === 1) m = cands[0];
    else if (d.preco_banco) m = cands.filter((c) => Math.abs(c.valor / Math.abs(d.qtd) / d.preco_banco - 1) < 0.12)
      .sort((a, b) => Math.abs(a.valor / Math.abs(d.qtd) - d.preco_banco) - Math.abs(b.valor / Math.abs(d.qtd) - d.preco_banco))[0] || null;
    if (m) m.usado = true;
    const lote = {
      ativo: d.ativo, tipo: tipoCart[d.ativo] || TIPO[d.subtipo] || 'Ação', data: m ? m.data : HOJE, qtd: d.qtd,
      preco: r4(m ? m.valor / Math.abs(d.qtd) : d.preco_banco), auto: 'Open Finance', origem_id: m ? m.id : null
    };
    if (!lote.preco) { avisos.push(`${d.ativo}: o banco mostra ${d.qtd > 0 ? '+' : ''}${d.qtd} cotas, mas sem preço para lançar.`); continue; }
    if (!m) avisos.push(`${d.ativo}: ${d.qtd > 0 ? 'compra' : 'venda'} de ${Math.abs(d.qtd)} cota(s) lançada com o preço de hoje (não achei o valor no extrato). Se o preço foi outro, me avise.`);
    novosLotes.push(lote);
  }
  if (novosLotes.length) cart.lotes.push(...novosLotes);
  // compra no extrato que, depois da liquidação (D+2), ainda não apareceu nas posições do banco
  for (const m of movs) if (!m.usado && m.data <= addDias(HOJE, -4))
    avisos.push(`${m.venda ? 'Venda' : 'Compra'} de renda variável de ${m.valor.toFixed(2).replace('.', ',')} em ${m.data.slice(8, 10)}/${m.data.slice(5, 7)} ainda não aparece nas posições que o banco envia. Lanço sozinho quando aparecer; se quiser antes, me diga o ativo e a quantidade.`);
})();
if (novosLotes.length) {
  await writeFile('apps/carteira.bin', await encrypt(JSON.stringify(cart, null, 1), salt));
  console.log('Carteira atualizada pelo banco: ' + novosLotes.map((l) => `${l.qtd} ${l.ativo} a ${l.preco} em ${l.data}`).join('; '));
}

const lotes = [...cart.lotes].sort((a, b) => (a.data < b.data ? -1 : 1));
const rf = cart.renda_fixa || [];
const inicio = [...lotes.map((l) => l.data), ...rf.map((r) => r.data)].sort()[0];
const desde12m = addDias(HOJE, -372);
const desde = inicio < desde12m ? inicio : desde12m;

const tickers = [...new Set(lotes.map((l) => l.ativo))];
const hist = {};
for (const t of tickers) {
  try { hist[t] = await historico(t + '.SA', addDias(desde, -7)); }
  catch (e) { avisos.push(`Cotação de ${t}: ${e.message}`); }
  await sleep(300);
}
let ibov = null; try { ibov = await historico('^BVSP', addDias(desde, -7)); } catch (e) { avisos.push('Ibovespa: ' + e.message); }
let cdi = []; try { cdi = await sgs(12, desde); } catch (e) { avisos.push('CDI: ' + e.message); }
let ipca = []; try { ipca = await sgs(433, addDias(desde, -40)); } catch (e) { avisos.push('IPCA: ' + e.message); }
let ipca12 = null; try { const x = await sgs(13522, addDias(HOJE, -70)); ipca12 = x.length ? x[x.length - 1] : null; } catch (e) { avisos.push('IPCA 12 meses: ' + e.message); }
let selic = null; try { const x = await sgs(432, addDias(HOJE, -10)); selic = x.length ? x[x.length - 1][1] : null; } catch {}

if (!Object.keys(hist).length || !ibov) falha('Sem cotações; dados antigos mantidos. ' + avisos.join(' | '));

const dataRef = ibov.serie[ibov.serie.length - 1][0]; // último pregão
const bench = (tipo, valor, de, ate) => {
  if (tipo === 'cdi') return valor * cdiFator(cdi, de, ate);
  if (tipo === 'ibov') { const a = precoEm(ibov.serie, de), b = precoEm(ibov.serie, ate); return a && b ? valor * b / a : null; }
  if (tipo === 'ipca') return valor * ipcaFator(ipca, de, ate);
};

// posições, custo médio (vendas não mudam o custo médio)
const pos = {};
for (const l of lotes) {
  const p = pos[l.ativo] || (pos[l.ativo] = { ativo: l.ativo, tipo: l.tipo, qtd: 0, custo: 0, realizado: 0, primeira: l.data, lotes: [] });
  if (l.qtd >= 0) { p.qtd += l.qtd; p.custo += l.qtd * l.preco; }
  else { const pm = p.qtd ? p.custo / p.qtd : 0, q = -l.qtd; p.realizado += (l.preco - pm) * q; p.custo -= pm * q; p.qtd -= q; }
  p.lotes.push(l);
}
const varPct = (serie, dias) => {
  if (!serie || serie.length < 2) return null;
  const ult = serie[serie.length - 1];
  const ref = dias === 1 ? serie[serie.length - 2][1] : precoEm(serie, addDias(ult[0], -dias));
  return ref ? r2((ult[1] / ref - 1) * 100) : null;
};
const ativos = Object.values(pos).filter((p) => p.qtd > 0.000001).map((p) => {
  const h = hist[p.ativo];
  const cot = h ? h.serie[h.serie.length - 1][1] : null;
  const valor = cot != null ? cot * p.qtd : null;
  const fluxos = p.lotes.map((l) => [l.data, l.qtd * l.preco]);
  const comp = (tipo) => { const v = fluxos.reduce((s, [d, a]) => s + (bench(tipo, a, d, HOJE) ?? a), 0); return r2((v / p.custo - 1) * 100); };
  const provs = h ? h.divs.filter(([d]) => d >= p.primeira).reduce((s, [, a]) => s + a * p.qtd, 0) : 0;
  return {
    ativo: p.ativo, nome: h ? h.nome : p.ativo, tipo: p.tipo, qtd: p.qtd, custo_medio: r4(p.custo / p.qtd), investido: r2(p.custo),
    cotacao: r2(cot), data_cotacao: h ? h.serie[h.serie.length - 1][0] : null,
    var_dia_pct: varPct(h && h.serie, 1), var_7d_pct: varPct(h && h.serie, 7), var_30d_pct: varPct(h && h.serie, 30),
    valor: r2(valor), resultado: r2(valor - p.custo), resultado_pct: r2((valor / p.custo - 1) * 100),
    proventos_estimados: r2(provs), resultado_com_proventos_pct: r2(((valor + provs) / p.custo - 1) * 100),
    cdi_mesmo_periodo_pct: comp('cdi'), ibov_mesmo_periodo_pct: comp('ibov'), ipca_mesmo_periodo_pct: comp('ipca'),
    primeira_compra: p.primeira, realizado: r2(p.realizado),
    historico: h ? h.serie.filter(([d]) => d >= addDias(p.primeira, -5)).map(([d, v]) => [d, r2(v)]) : []
  };
}).sort((a, b) => (b.valor || 0) - (a.valor || 0));

const rendaFixa = rf.map((r) => {
  const f = cdiFator(cdi, r.data, HOJE, (r.pct_cdi || 100) / 100);
  return { nome: r.nome, data: r.data, vencimento: r.vencimento || null, aplicado: r2(r.aplicado), pct_cdi: r.pct_cdi, valor_bruto: r2(r.aplicado * f), rendimento: r2(r.aplicado * (f - 1)), rendimento_pct: r2((f - 1) * 100) };
});

// série diária: quanto valeria hoje o mesmo dinheiro em cada alternativa
const fluxosTodos = [...lotes.map((l) => [l.data, l.qtd * l.preco]), ...rf.map((r) => [r.data, r.aplicado])].sort((a, b) => (a[0] < b[0] ? -1 : 1));
const datas = ibov.serie.map(([d]) => d).filter((d) => d >= inicio);
if (datas[datas.length - 1] !== HOJE && HOJE > datas[datas.length - 1]) { /* antes do pregão: o último ponto é o fechamento anterior */ }
const serie = datas.map((d) => {
  const fl = fluxosTodos.filter(([fd]) => fd <= d);
  const investido = fl.reduce((s, [, a]) => s + a, 0);
  let carteira = 0;
  for (const p of Object.values(pos)) {
    const q = p.lotes.filter((l) => l.data <= d).reduce((s, l) => s + l.qtd, 0);
    const h = hist[p.ativo]; const pr = h ? precoEm(h.serie, d) : null;
    carteira += q * (pr ?? 0);
  }
  for (const r of rf) if (r.data <= d) carteira += r.aplicado * cdiFator(cdi, r.data, addDias(d, 1), (r.pct_cdi || 100) / 100);
  const b = (t) => fl.reduce((s, [fd, a]) => s + (bench(t, a, fd, addDias(d, 1)) ?? a), 0);
  return { data: d, investido: r2(investido), carteira: r2(carteira), cdi: r2(b('cdi')), ibov: r2(b('ibov')), ipca: r2(b('ipca')) };
});

const tot = serie[serie.length - 1];
const pct = (v) => r2((v / tot.investido - 1) * 100);
const cdi12 = r2((cdiFator(cdi, addDias(HOJE, -365), HOJE) - 1) * 100);
const ib12a = precoEm(ibov.serie, addDias(dataRef, -365)), ibUlt = ibov.serie[ibov.serie.length - 1][1];

// ---------- proventos ----------
// Cada data-com (histórico de dividendos do Yahoo, data "ex") × quantidade que você tinha antes dela.
// O banco credita como "Valor recebido de Investimentos" sem dizer o ativo: casamos pelo valor e pela data.
const qtdAntes = (p, d) => p.lotes.filter((l) => l.data < d).reduce((s, l) => s + l.qtd, 0);
const provs = [];
for (const p of Object.values(pos)) {
  const h = hist[p.ativo]; if (!h) continue;
  for (const [d, a] of h.divs) {
    if (d <= p.primeira) continue;
    const q = qtdAntes(p, d); if (q <= 0.000001) continue;
    provs.push({ ativo: p.ativo, tipo: p.tipo, data_com: d, valor_cota: r4(a), qtd: q, bruto: r2(a * q), valor: r2(a * q), pago_em: null, status: 'estimado' });
  }
}
provs.sort((a, b) => (a.data_com < b.data_com ? -1 : 1));
const creditos = of ? of.transacoes.filter((t) => t.valor > 0 && t.valor < 200 && !t.cartao && /recebido de investimento|provento|dividend|rendimento|jcp|juros s\/? ?capital/i.test(t.descricao || ''))
  .map((t) => ({ data: t.data, valor: t.valor, usado: false })).sort((a, b) => (a.data < b.data ? -1 : 1)) : [];
const inicioOF = creditos.length ? of.transacoes.reduce((m, t) => (t.data < m ? t.data : m), HOJE) : null;
for (const p of provs) {
  // valor cheio (dividendos/FII) ou 85% (JCP, com 15% de IR na fonte)
  const alvo = [p.bruto, r2(p.bruto * 0.85)];
  const c = creditos.find((c) => !c.usado && c.data >= p.data_com && c.data <= addDias(p.data_com, 75) && alvo.some((v) => Math.abs(c.valor - v) <= Math.max(0.02, v * 0.03)));
  if (c) { c.usado = true; p.pago_em = c.data; p.valor = r2(c.valor); p.status = 'recebido'; }
  else if (p.data_com >= addDias(HOJE, -45)) p.status = 'a_receber';
  else if (inicioOF && p.data_com >= inicioOF) p.status = 'nao_encontrado';
}
const porAtivo = {};
provs.forEach((p) => { if (p.status !== 'a_receber') porAtivo[p.ativo] = (porAtivo[p.ativo] || 0) + p.valor; });
for (const a of ativos) {
  const v = porAtivo[a.ativo] || 0;
  a.proventos_estimados = r2(v);
  a.resultado_com_proventos_pct = a.valor != null ? r2(((a.valor + v) / a.investido - 1) * 100) : null;
}
const proventos = {
  lista: provs.slice().reverse(),
  total: r2(provs.filter((p) => p.status !== 'a_receber').reduce((s, p) => s + p.valor, 0)),
  confirmado: r2(provs.filter((p) => p.status === 'recebido').reduce((s, p) => s + p.valor, 0)),
  a_receber: r2(provs.filter((p) => p.status === 'a_receber').reduce((s, p) => s + p.valor, 0)),
  // créditos de investimento que não bateram com nenhum provento (rendimentos de caixinha/RDB, centavos etc.)
  outros_creditos: creditos.filter((c) => !c.usado && c.valor < 50).map((c) => ({ data: c.data, valor: r2(c.valor) }))
};

const dados = {
  gerado_em: new Date().toISOString(),
  data_referencia: dataRef,
  mercado: {
    ibov: r2(ibUlt), ibov_var_dia_pct: varPct(ibov.serie, 1), ibov_12m_pct: ib12a ? r2((ibUlt / ib12a - 1) * 100) : null,
    cdi_dia_pct: cdi.length ? cdi[cdi.length - 1][1] : null, cdi_12m_pct: cdi12, selic_meta: selic,
    ipca_ultimo: ipca.length ? { mes: ipca[ipca.length - 1][0].slice(0, 7), pct: ipca[ipca.length - 1][1] } : null,
    ipca_12m_pct: ipca12 ? ipca12[1] : null
  },
  carteira: {
    inicio, investido: tot.investido, valor: tot.carteira, resultado: r2(tot.carteira - tot.investido), resultado_pct: pct(tot.carteira),
    cdi_pct: pct(tot.cdi), ibov_pct: pct(tot.ibov), ipca_pct: pct(tot.ipca),
    cdi_valor: tot.cdi, ibov_valor: tot.ibov, ipca_valor: tot.ipca,
    variacao_dia: r2(ativos.reduce((s, a) => s + (a.var_dia_pct != null && a.valor != null ? a.valor - a.valor / (1 + a.var_dia_pct / 100) : 0), 0)),
    ativos, renda_fixa: rendaFixa, serie,
    // compras/vendas que o robô lançou sozinho a partir do banco (as mais recentes)
    lotes_auto: cart.lotes.filter((l) => l.auto).sort((a, b) => (a.data < b.data ? 1 : -1)).slice(0, 10)
      .map((l) => ({ ativo: l.ativo, data: l.data, qtd: l.qtd, preco: l.preco, estimado: !l.origem_id }))
  },
  proventos,
  openfinance: of,
  avisos
};

await writeFile('apps/dados.bin', await encrypt(JSON.stringify(dados), salt));
console.log(`OK ${dados.gerado_em} · ref ${dataRef} · ${ativos.length} ativos · carteira ${tot.carteira} (${pct(tot.carteira)}%) · CDI ${pct(tot.cdi)}% · IBOV ${pct(tot.ibov)}% · IPCA ${pct(tot.ipca)}% · Open Finance: ${of ? of.contas.length + ' contas, ' + of.transacoes.length + ' lançamentos' : 'não configurado'}`);
if (avisos.length) console.log('::warning::' + avisos.join(' | '));
