const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3000;
const BSC_RPC_URL = process.env.BSC_RPC_URL || 'https://bsc-dataseed.bnbchain.org';
const DEPOSIT_WALLET = '0xe88fc03654c834163fd54b9c3dacb7528a2b7f20'.toLowerCase();
const USDT_CONTRACT = '0x55d398326f99059ff775485246999027b3197955'.toLowerCase();
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

const DB_FILE_PATH = path.join(__dirname, 'db.json');

// Binance API keys (read-only deposit history ke liye)
const BINANCE_API_KEY = (process.env.BINANCE_API_KEY || '').trim();
const BINANCE_API_SECRET = (process.env.BINANCE_API_SECRET || '').trim();

// Manual pre-approved off-chain IDs: format "443599240562:25" ya sirf "443599240562" (comma separated)
const APPROVED_OFFCHAIN_MAP = new Map();
for (const entry of String(process.env.APPROVED_OFFCHAIN_IDS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)) {
  const [idPart, amtPart] = entry.split(':').map((x) => x.trim());
  if (idPart) {
    const parsedAmt = amtPart !== undefined && amtPart !== '' ? Number(amtPart) : null;
    APPROVED_OFFCHAIN_MAP.set(idPart, Number.isFinite(parsedAmt) ? parsedAmt : null);
  }
}

const PLAN_PRICES = {
  monthly_25: 25,
  yearly_250: 250,
  lifetime_990: 990
};

const verifiedPayments = new Map();
const usedPaymentIds = new Set();
const registeredAccounts = new Map();

function loadDatabase() {
  try {
    if (!fs.existsSync(DB_FILE_PATH)) return;
    const raw = fs.readFileSync(DB_FILE_PATH, 'utf8');
    if (!raw.trim()) return;
    const parsed = JSON.parse(raw);

    if (Array.isArray(parsed.usedPaymentIds)) {
      for (const id of parsed.usedPaymentIds) usedPaymentIds.add(String(id));
    }

    if (parsed.verifiedPayments && typeof parsed.verifiedPayments === 'object') {
      for (const [k, v] of Object.entries(parsed.verifiedPayments)) {
        if (v && typeof v === 'object') verifiedPayments.set(String(k), v);
      }
    }

    if (parsed.registeredAccounts && typeof parsed.registeredAccounts === 'object') {
      for (const [k, v] of Object.entries(parsed.registeredAccounts)) {
        if (v && typeof v === 'object') registeredAccounts.set(String(k), v);
      }
    }
  } catch (err) {
    console.error('Database load error:', err.message || err);
  }
}

function saveDatabase() {
  try {
    const payload = {
      usedPaymentIds: Array.from(usedPaymentIds),
      verifiedPayments: Object.fromEntries(verifiedPayments.entries()),
      registeredAccounts: Object.fromEntries(registeredAccounts.entries()),
      updatedAt: new Date().toISOString()
    };
    const tmpPath = `${DB_FILE_PATH}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf8');
    fs.renameSync(tmpPath, DB_FILE_PATH);
  } catch (err) {
    console.error('Database save error:', err.message || err);
  }
}

loadDatabase();

function normalizePaymentInput(input) {
  const raw = String(input || '').replace(/\s+/g, ' ').trim();
  if (!raw) return null;

  if (/^0x[a-fA-F0-9]{64}$/.test(raw)) {
    return {
      valid: true,
      idType: 'onchain',
      canonicalId: raw.toLowerCase(),
      offchainRef: ''
    };
  }

  const m = raw.match(/^(?:off[\s\-_]*chain(?:\s+transfer)?[\s:_-]*)?(\d{6,24})$/i);
  if (m && m[1]) {
    const refDigits = m[1];
    return {
      valid: true,
      idType: 'offchain',
      canonicalId: `offchain:${refDigits}`,
      displayId: `Off-chain Transfer ${refDigits}`,
      offchainRef: refDigits
    };
  }

  return { valid: false };
}

async function rpcCall(method, params) {
  const res = await fetch(BSC_RPC_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method,
      params
    })
  });
  const data = await res.json();
  if (data.error) throw new Error(data.error.message || 'RPC error');
  return data.result;
}

function decodeUsdtTransferAmount(dataHex) {
  if (!dataHex || dataHex === '0x') return 0;
  const rawUnits = BigInt(dataHex);
  const divisor = BigInt('1000000000000000000');
  return Number(rawUnits / divisor) + Number(rawUnits % divisor) / 1e18;
}

async function verifyOnChainBeP20(hash, expectedUsd) {
  const receipt = await rpcCall('eth_getTransactionReceipt', [hash]);
  if (!receipt) {
    return {
      ok: false,
      status: 404,
      message: 'Transaction abhi blockchain par nahi mila ya pending hai. Thori der baad try karein.'
    };
  }
  if (receipt.status !== '0x1') {
    return {
      ok: false,
      status: 400,
      message: 'Blockchain transaction failed hai.'
    };
  }

  let matchedUsdtAmount = 0;
  for (const log of (receipt.logs || [])) {
    const logAddr = String(log.address || '').toLowerCase();
    const topic0 = String((log.topics && log.topics[0]) || '').toLowerCase();
    const toTopic = String((log.topics && log.topics[2]) || '').toLowerCase();
    const toAddr = toTopic ? ('0x' + toTopic.slice(-40)).toLowerCase() : '';

    if (logAddr === USDT_CONTRACT && topic0 === TRANSFER_TOPIC && toAddr === DEPOSIT_WALLET) {
      matchedUsdtAmount += decodeUsdtTransferAmount(log.data);
    }
  }

  if (matchedUsdtAmount < expectedUsd) {
    return {
      ok: false,
      status: 400,
      message: `Deposit wallet par $${expectedUsd} BEP20 USDT transfer nahi mila (detected: $${matchedUsdtAmount.toFixed(2)}).`
    };
  }

  return {
    ok: true,
    verifiedAmountUsd: matchedUsdtAmount,
    message: `BEP20 payment verify ho gaya ($${matchedUsdtAmount.toFixed(2)} USDT).`
  };
}

async function checkBinanceDepositHistory(offchainRef, expectedUsd) {
  if (!BINANCE_API_KEY || !BINANCE_API_SECRET) return null;
  try {
    const timestamp = Date.now();
    const query = `coin=USDT&timestamp=${timestamp}`;
    const sig = crypto.createHmac('sha256', BINANCE_API_SECRET).update(query).digest('hex');
    const url = `https://api.binance.com/sapi/v1/capital/deposit/hisrec?${query}&signature=${sig}`;
    const r = await fetch(url, { headers: { 'X-MBX-APIKEY': BINANCE_API_KEY } });
    const data = await r.json();
    if (!r.ok || !Array.isArray(data)) {
      return {
        ok: false,
        status: 502,
        message: 'Binance deposit record check nahi ho saka. Thori der baad try karein.'
      };
    }

    const foundById = data.find((item) => {
      const txStr = String(item.txId || '');
      return txStr === offchainRef || txStr.includes(offchainRef);
    });

    if (!foundById) {
      return {
        ok: false,
        status: 404,
        message: `Binance record mein Off-chain Transfer ${offchainRef} nahi mila.`
      };
    }

    const amt = Number(foundById.amount || 0);
    const statusOk = Number(foundById.status) === 1;

    if (!statusOk) {
      return {
        ok: false,
        status: 400,
        message: `Off-chain Transfer ${offchainRef} abhi complete/success nahi hua.`
      };
    }

    if (amt < expectedUsd) {
      return {
        ok: false,
        status: 400,
        message: `Kam dollar bheje gaye hain! Zaroori: $${expectedUsd} USDT, mila: $${amt.toFixed(2)} USDT. App open nahi hogi.`
      };
    }

    return {
      ok: true,
      verifiedAmountUsd: amt,
      message: `Off-chain USDT transfer verify ho gaya ($${amt.toFixed(2)} USDT).`
    };
  } catch (e) {
    return {
      ok: false,
      status: 500,
      message: 'Binance verification error: ' + (e.message || 'Unknown error')
    };
  }
}

async function verifyOffChainTransfer(offchainRef, displayId, expectedUsd) {
  if (APPROVED_OFFCHAIN_MAP.has(offchainRef)) {
    const approvedAmt = APPROVED_OFFCHAIN_MAP.get(offchainRef);
    const effectiveAmt = approvedAmt !== null ? approvedAmt : expectedUsd;
    if (effectiveAmt < expectedUsd) {
      return {
        ok: false,
        status: 400,
        message: `Kam dollar approve hain ($${effectiveAmt.toFixed(2)}), plan ke liye $${expectedUsd} USDT chahiye.`
      };
    }
    return {
      ok: true,
      verifiedAmountUsd: effectiveAmt,
      message: `${displayId} ($${effectiveAmt.toFixed(2)} USDT) verify ho gaya! Ab apna account banayein.`
    };
  }

  if (BINANCE_API_KEY && BINANCE_API_SECRET) {
    return await checkBinanceDepositHistory(offchainRef, expectedUsd);
  }

  return {
    ok: false,
    status: 403,
    message: `Off-chain transfer auto-verify ke liye Binance API keys ya approved ID zaroori hai. Kam dollar ya unverified ID par app open nahi hogi.`
  };
}

app.post('/api/verify-usdt', async (req, res) => {
  try {
    const { plan, txHash, txId, paymentId } = req.body || {};
    const rawCandidate = txId || paymentId || txHash || '';
    const parsed = normalizePaymentInput(rawCandidate);

    if (!parsed || !parsed.valid) {
      return res.status(400).json({
        verified: false,
        message: 'Invalid BEP20 TxHash ya Off-chain Transfer ID format.'
      });
    }

    if (usedPaymentIds.has(parsed.canonicalId)) {
      return res.status(409).json({
        verified: false,
        message: 'Ye Transaction / Off-chain ID pehle hi istemal ho chuka hai.'
      });
    }

    const expectedUsd = PLAN_PRICES[plan] || 25;

    let checkRes;
    if (parsed.idType === 'onchain') {
      checkRes = await verifyOnChainBeP20(parsed.canonicalId, expectedUsd);
    } else {
      checkRes = await verifyOffChainTransfer(parsed.offchainRef, parsed.displayId, expectedUsd);
    }

    if (!checkRes.ok) {
      return res.status(checkRes.status || 400).json({
        verified: false,
        message: checkRes.message
      });
    }

    usedPaymentIds.add(parsed.canonicalId);
    const paymentToken = parsed.idType === 'onchain'
      ? parsed.canonicalId
      : `offchain_${parsed.offchainRef}_${crypto.randomBytes(4).toString('hex')}`;

    verifiedPayments.set(paymentToken, {
      token: paymentToken,
      idType: parsed.idType,
      canonicalId: parsed.canonicalId,
      amountUsd: checkRes.verifiedAmountUsd,
      plan: plan || 'monthly_25',
      usedByPhone: null,
      createdAt: Date.now()
    });

    saveDatabase();

    return res.json({
      verified: true,
      paymentToken,
      idType: parsed.idType,
      verifiedAmountUsd: checkRes.verifiedAmountUsd,
      message: checkRes.message
    });
  } catch (err) {
    return res.status(500).json({
      verified: false,
      message: 'Verification error: ' + (err.message || 'Unknown error')
    });
  }
});

app.post('/api/subscription/register-account', (req, res) => {
  const { paymentToken, phone, name, gmail, pin, plan, amountUsd, initialBalance } = req.body || {};
  const cleanToken = String(paymentToken || '').trim();
  const cleanPhone = String(phone || '').trim();
  const cleanPin = String(pin || '').trim();

  const paymentRecord = verifiedPayments.get(cleanToken);
  if (!cleanToken || !paymentRecord) {
    return res.status(403).json({
      ok: false,
      message: 'Valid verified payment token zaroori hai. Pehle Verify karein.'
    });
  }

  const requiredUsd = PLAN_PRICES[plan || paymentRecord.plan] || 25;
  if (Number(paymentRecord.amountUsd || 0) < requiredUsd) {
    return res.status(400).json({
      ok: false,
      message: `Kam payment ($${Number(paymentRecord.amountUsd || 0).toFixed(2)}) ki wajah se account open nahi ho sakta. $${requiredUsd} USDT zaroori hai.`
    });
  }

  if (paymentRecord.usedByPhone && paymentRecord.usedByPhone !== cleanPhone) {
    return res.status(409).json({
      ok: false,
      message: 'Ye payment token kisi aur account par use ho chuka hai.'
    });
  }

  if (!/^03\d{9}$/.test(cleanPhone) || !name || !gmail || !/^\d{5}$/.test(cleanPin)) {
    return res.status(400).json({
      ok: false,
      message: 'Account details incomplete hain (Phone 03XXXXXXXXX aur 5-digit PIN zaroori hai).'
    });
  }

  paymentRecord.usedByPhone = cleanPhone;
  const resolvedBalance = typeof initialBalance === 'number' ? initialBalance : 200000;

  const accountData = {
    phone: cleanPhone,
    name: String(name).trim(),
    gmail: String(gmail).trim(),
    pin: cleanPin,
    plan: plan || paymentRecord.plan || 'monthly_25',
    amountUsd: Number(amountUsd || paymentRecord.amountUsd || 25),
    paymentToken: cleanToken,
    balance: resolvedBalance,
    createdAt: Date.now()
  };

  registeredAccounts.set(cleanPhone, accountData);
  saveDatabase();

  return res.json({
    ok: true,
    paymentToken: cleanToken,
    account: accountData,
    message: 'Account register ho gaya with Rs. 200,000 balance.'
  });
});

app.post('/api/subscription/restore', (req, res) => {
  const { phone, pin } = req.body || {};
  const cleanPhone = String(phone || '').trim();
  const cleanPin = String(pin || '').trim();

  if (!/^03\d{9}$/.test(cleanPhone) || !/^\d{5}$/.test(cleanPin)) {
    return res.status(400).json({
      ok: false,
      message: 'Sahi mobile number aur 5-digit PIN daalein.'
    });
  }

  const acc = registeredAccounts.get(cleanPhone);
  if (!acc || acc.pin !== cleanPin || !acc.paymentToken) {
    return res.status(404).json({
      ok: false,
      message: 'Is mobile number aur PIN ke saath koi active subscription nahi mili.'
    });
  }

  const requiredUsd = PLAN_PRICES[acc.plan] || 25;
  if (Number(acc.amountUsd || 0) < requiredUsd) {
    return res.status(403).json({
      ok: false,
      message: 'Subscription amount kam hone ki wajah se account active nahi hai.'
    });
  }

  return res.json({
    ok: true,
    paymentToken: acc.paymentToken,
    plan: acc.plan,
    amountUsd: acc.amountUsd,
    account: acc,
    message: 'Subscription restore ho gayi.'
  });
});

app.listen(PORT, () => {
  console.log(`USDT backend running on port ${PORT}`);
});
