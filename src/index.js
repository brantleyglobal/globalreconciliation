import { ethers } from "ethers";
import * as bitcoin from 'bitcoinjs-lib';
import * as secp256k1 from '@noble/secp256k1';
import { ECPairFactory } from 'ecpair';
import axios from 'axios';


const methods = {
	
	async sendReconciliation({ to, amount, tokenAddress, chain }, env) {
    const CHAIN_RPC_URLS = {
      ethereum: env.ETHEREUM_RPC_URL,
      polygon: env.POLYGON_RPC_URL,
      bitcoin: env.BITCOIN_RPC_URL,
      global: env.DEX_RPC_URL
    };

    if (!amount || !CHAIN_RPC_URLS[chain]) {
      throw new Error(`Missing amount or unsupported chain: ${chain}`);
    }

    if (chain === "bitcoin") {
      // Validate BTC address format
      if (!/^([13]|bc1)[a-zA-HJ-NP-Z0-9]{25,39}$/.test(to)) {
        throw new Error("Invalid Bitcoin address");
      }

      const ECPair = ECPairFactory(secp256k1);
      const NETWORK = bitcoin.networks.bitcoin;
      const keyPair = ECPair.fromWIF(env.B_KEY);
      const { address: fromAddress } = bitcoin.payments.p2pkh({
        pubkey: keyPair.publicKey,
        network: NETWORK
      });

      // Fetch UTXOs
      const utxos = await axios.get(`https://blockstream.info/api/address/${fromAddress}/utxo`);
      const utxo = utxos.data[0];
      if (!utxo) throw new Error("No UTXOs available");

      // Fetch full raw transaction for nonWitnessUtxo
      const rawTxHex = await axios.get(`https://blockstream.info/api/tx/${utxo.txid}/hex`).then(r => r.data);

      const humanAmount = ethers.utils.formatUnits(amount, 18);
      const amountSats = ethers.utils.parseUnits(humanAmount, 8);
      const fee = 1000;
      if (amountSats <= fee) throw new Error("Amount too low to cover fee");

      const amountToSend = amountSats - fee;

      const psbt = new bitcoin.Psbt({ network: NETWORK });

      psbt.addInput({
        hash: utxo.txid,
        index: utxo.vout,
        nonWitnessUtxo: Buffer.from(rawTxHex, 'hex')
      });

      psbt.addOutput({ address: to, value: amountToSend });
      psbt.addOutput({ address: fromAddress, value: utxo.value - amountSats });

      psbt.signInput(0, keyPair);
      psbt.finalizeAllInputs();

      const rawTx = psbt.extractTransaction().toHex();

      const broadcast = await axios.post("https://blockstream.info/api/tx", rawTx, {
        headers: { "Content-Type": "text/plain" }
      });

      return {
        txHash: broadcast.data,
        status: "success"
      };
    } else {

      // EVM chains (Ethereum, Polygon)
      if (!ethers.utils.isAddress(to)) {
        throw new Error("Invalid EVM address");
      }

      const provider = new ethers.providers.JsonRpcProvider(CHAIN_RPC_URLS[chain]);
      const wallet = new ethers.Wallet(env.CUSTODIAN_PRIVATE_KEY, provider);
      const NATIVE_ETH_ADDRESS = "0x00000000000000000000000000000000000000E0";
      const NATIVE_GBD_ADDRESS = "0x0000000000000000000000000000000000000000";

      if (tokenAddress === NATIVE_ETH_ADDRESS || tokenAddress === NATIVE_GBD_ADDRESS) {
        // Native ETH or native token on your chain
        const tx = await wallet.sendTransaction({
          to,
          value: ethers.BigNumber.from(amount)
        });

        const receipt = await tx.wait();

        return {
          txHash: receipt.transactionHash,
          blockNumber: receipt.blockNumber,
          status: receipt.status === 1 ? "success" : "fail"
        };
      } else {
        // ERC-20 token transfer
        const erc20Abi = ["function transfer(address to, uint amount) returns (bool)"];
        const tokenContract = new ethers.Contract(tokenAddress, erc20Abi, wallet);

        const decimals = await tokenContract.decimals();

        // Scale amount from 18 decimals to token's native decimals
        const humanAmount = ethers.utils.formatUnits(amount, 18);
        const scaledAmount = ethers.utils.parseUnits(humanAmount, decimals);

        // Transfer using scaled amount
        const tx = await tokenContract.transfer(to, scaledAmount);
        const receipt = await tx.wait();

        return {
          txHash: receipt.transactionHash,
          blockNumber: receipt.blockNumber,
          status: receipt.status === 1 ? "success" : "fail"
        };
      }
    }
  }

};

export default {
  async fetch(request, env) {
    // Step 1: Handle CORS preflight
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "https://brantley-global.com",
          "Access-Control-Allow-Methods": "POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, x-api-key",
          "Access-Control-Max-Age": "86400"
        }
      });
    }

    try {
      // Step 2: API key validation
      const apiKey = request.headers.get("x-api-key");
      if (apiKey !== env.API_SECRET) {
        return new Response("Unauthorized", {
          status: 401,
          headers: {
            "Access-Control-Allow-Origin": "https://brantley-global.com"
          }
        });
      }

      // Step 3: Parse request
      const body = await request.json();
      const { method, params, id } = body;

      if (!method || !methods[method]) {
        return Response.json({
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: "Method not found" }
        }, {
          headers: {
            "Access-Control-Allow-Origin": "https://brantley-global.com"
          }
        });
      }

      //Step 4: Call method
      const result = await methods[method](params, env);
      return Response.json({
        jsonrpc: "2.0",
        id,
        result
      }, {
        headers: {
          "Access-Control-Allow-Origin": "https://brantley-global.com"
        }
      });

    } catch (err) {
      return Response.json({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32000, message: err.message }
      }, {
        headers: {
          "Access-Control-Allow-Origin": "https://brantley-global.com"
        }
      });
    }
  }
};
