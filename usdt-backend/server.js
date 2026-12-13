const express = require('express');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3000;
const BSC_RPC_URL = process.env.BSC_RPC_URL || 'https://bsc-dataseed.bnbchain.org';
const DEPOSIT_WALLET = '0xe88fc03654c834163fd54b9c3dacb7528a2b7f20'.toLowerCase();
const USDT_CONTRACT = '0x55d398326f99059ff775485246999027b3197955'.toLowerCase();
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

const PLAN_PRICES = {
  monthly_25: 25,
  yearly_250: 250,
  lifetime_990: 990
};

const usedTxHashes = new Set();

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

app.post('/api/verify-usdt', async (req, res) => {
  try {
    const { plan, txHash, txId } = req.body || {};
    const hash = String(txHash || txId || '').trim().toLowerCase();

    if (!/^0x[a-f0-9]{64}$/.test(hash)) {
      return res.status(400).json({ verified: false, message: 'Invalid BEP20 TxHash format.' });
    }

    if (usedTxHashes.has(hash)) {
      return res.status(409).json({ verified: false, message: 'Ye TxHash pehle hi istemal ho chuka hai.' });
    }

    const expectedUsd = PLAN_PRICES[plan] || 25;
    const receipt = await rpcCall('eth_getTransactionReceipt', [hash]);

    if (!receipt) {
      return res.status(404).json({
        verified: false,
        message: 'Transaction abhi blockchain par nahi mila ya pending hai. Thori der baad try karein.'
      });
    }

    if (receipt.status !== '0x1') {
      return res.status(400).json({ verified: false, message: 'Blockchain transaction failed hai.' });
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
      return res.status(400).json({
        verified: false,
        message: `Deposit wallet par $${expectedUsd} BEP20 USDT transfer nahi mila (detected: $${matchedUsdtAmount.toFixed(2)}).`
      });
    }

    usedTxHashes.add(hash);
    return res.json({
      verified: true,
      paymentToken: hash,
      verifiedAmountUsd: matchedUsdtAmount,
      message: `BEP20 payment verify ho gaya ($${matchedUsdtAmount.toFixed(2)} USDT).`
    });
  } catch (err) {
    return res.status(500).json({
      verified: false,
      message: 'Verification error: ' + (err.message || 'Unknown error')
    });
  }
});

app.post('/api/subscription/register-account', (req, res) => {
  const { paymentToken, phone, name, gmail, pin } = req.body || {};
  const cleanHash = String(paymentToken || '').trim().toLowerCase();
  if (!cleanHash || !usedTxHashes.has(cleanHash)) {
    return res.status(403).json({ ok: false, message: 'Valid verified TxHash token zaroori hai.' });
  }
  if (!/^03\d{9}$/.test(String(phone || '').trim()) || !name || !gmail || !/^\d{5}$/.test(String(pin || '').trim())) {
    return res.status(400).json({ ok: false, message: 'Account details incomplete hain.' });
  }
  return res.json({ ok: true, message: 'Account register ho gaya with Rs. 200,000 balance.' });
});

app.listen(PORT, () => {
  console.log(`USDT backend running on port ${PORT}`);
});

