/**
 * Неделя 11: свои тестовые токены + свой CLMM-пул на Raydium (devnet).
 *
 * Что делает скрипт:
 *   1. Создаёт два SPL-токена (decimals = 6) и минтит их на кошелёк
 *   2. Создаёт CLMM-пул TOKEN_A / TOKEN_B на Raydium devnet
 *   3. Добавляет начальную ликвидность в пул
 *   4. Сохраняет адреса в devnet-pool.json и app/public/devnet-pool.json
 *
 * Запуск:
 *   yarn create-pool
 *
 * Кошелёк: ANCHOR_WALLET или ~/.config/solana/id.json. RPC: DEVNET_RPC или публичный devnet.
 */

import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import BN from "bn.js";
import {
  TOKEN_PROGRAM_ID,
  createMint,
  getOrCreateAssociatedTokenAccount,
  mintTo,
} from "@solana/spl-token";
import {
  Raydium,
  DEVNET_PROGRAM_ID,
  DEV_API_URLS,
  TickUtils,
  TxVersion,
} from "@raydium-io/raydium-sdk-v2";
import Decimal from "decimal.js";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

// ─────────────────────────────────────────────────────────────────────────────
// Настройки
// ─────────────────────────────────────────────────────────────────────────────

const RPC_URL = process.env.DEVNET_RPC ?? "https://api.devnet.solana.com";
const DEVNET_GENESIS_HASH = "EtWTRABZaY6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const DECIMALS = 6;
const MINT_AMOUNT = 1_000_000; // сколько токенов каждого вида минтим себе (целых)
const INITIAL_PRICE = 1; // стартовая цена: 1 TOKEN_A = 1 TOKEN_B
const TICK_SPACING = 60; // 60 — стандартный шаг для обычных пар (комиссия 0.25%)
const OUT_FILE = path.join(__dirname, "..", "devnet-pool.json");

function loadWallet(): Keypair {
  const keyPath = process.env.ANCHOR_WALLET ?? path.join(os.homedir(), ".config", "solana", "id.json");
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(keyPath, "utf-8"))));
}

async function main() {
  const owner = loadWallet();
  const connection = new Connection(RPC_URL, "confirmed");
  const genesisHash = await connection.getGenesisHash();
  if (genesisHash !== DEVNET_GENESIS_HASH) {
    throw new Error(`Refusing to create tokens or a pool on a non-Devnet cluster (genesis hash: ${genesisHash})`);
  }
  console.log("Кошелёк:", owner.publicKey.toBase58());
  console.log("Баланс :", (await connection.getBalance(owner.publicKey)) / 1e9, "SOL");

  // ─── 1. Свои токены ────────────────────────────────────────────────────────
  console.log("\n[1/4] Создаю тестовые токены...");
  const mintA = await createMint(connection, owner, owner.publicKey, null, DECIMALS);
  const mintB = await createMint(connection, owner, owner.publicKey, null, DECIMALS);
  for (const [name, mint] of [["TOKEN_A", mintA], ["TOKEN_B", mintB]] as const) {
    const ata = await getOrCreateAssociatedTokenAccount(connection, owner, mint, owner.publicKey);
    await mintTo(connection, owner, mint, ata.address, owner, BigInt(MINT_AMOUNT) * BigInt(10 ** DECIMALS));
    console.log(`  ${name}: ${mint.toBase58()} (заминчено ${MINT_AMOUNT})`);
  }

  // ─── 2. CLMM-пул на Raydium ────────────────────────────────────────────────
  console.log("\n[2/4] Создаю CLMM-пул на Raydium devnet...");
  const raydium = await Raydium.load({
    owner,
    connection,
    cluster: "devnet",
    disableFeatureCheck: true,
    disableLoadToken: true,
    blockhashCommitment: "finalized",
    urlConfigs: DEV_API_URLS,
  });

  // Конфиг комиссий берём из API Raydium (devnet)
  const configs = await raydium.api.getClmmConfigs();
  const config = configs.find((c) => c.tickSpacing === TICK_SPACING) ?? configs[0];
  if (!config) throw new Error("Raydium API не вернул ни одного CLMM-конфига");
  console.log(`  Конфиг: ${config.id} (tickSpacing=${config.tickSpacing}, fee=${config.tradeFeeRate / 10000}%)`);

  const token = (mint: PublicKey) =>
    ({ address: mint.toBase58(), programId: TOKEN_PROGRAM_ID.toBase58(), decimals: DECIMALS } as any);

  const { execute, extInfo } = await raydium.clmm.createPool({
    programId: DEVNET_PROGRAM_ID.CLMM_PROGRAM_ID,
    mint1: token(mintA),
    mint2: token(mintB),
    ammConfig: { ...config, id: new PublicKey(config.id), fundOwner: "", description: "" } as any,
    initialPrice: new Decimal(INITIAL_PRICE),
    txVersion: TxVersion.V0,
  });
  const { txId } = await execute({ sendAndConfirm: true });
  const poolId = String((extInfo as any).address.id);
  console.log("  Pool:", poolId);
  console.log("  Tx  :", `https://explorer.solana.com/tx/${txId}?cluster=devnet`);

  // The pool starts empty; seed a demo range so swaps and vault positions have liquidity.
  console.log("\n[3/4] Добавляю начальную ликвидность в диапазоне 0.5–2...");
  const { poolInfo, poolKeys } = await raydium.clmm.getPoolInfoFromRpc(poolId);
  const tickAt = (price: number) =>
    TickUtils.getPriceAndTick({ poolInfo, price: new Decimal(price), baseIn: true }).tick;
  const liquidity = await raydium.clmm.openPositionFromBase({
    poolInfo,
    poolKeys,
    tickLower: tickAt(0.5),
    tickUpper: tickAt(2),
    base: "MintA",
    baseAmount: new BN(10_000 * 10 ** DECIMALS),
    otherAmountMax: new BN(20_000 * 10 ** DECIMALS),
    ownerInfo: { useSOLBalance: false },
    nft2022: true,
    txVersion: TxVersion.V0,
  } as any);
  const { txId: liquidityTxId } = await liquidity.execute({ sendAndConfirm: true });
  console.log("  Liquidity tx:", `https://explorer.solana.com/tx/${liquidityTxId}?cluster=devnet`);

  // ─── 4. Сохраняем адреса ───────────────────────────────────────────────────
  const poolConfig = {
    cluster: "devnet",
    clmmProgram: DEVNET_PROGRAM_ID.CLMM_PROGRAM_ID.toBase58(),
    tokenA: mintA.toBase58(),
    tokenB: mintB.toBase58(),
    poolId,
    ammConfig: config.id.toString(),
    tx: txId,
    liquidityTx: liquidityTxId,
  };
  const serializedConfig = JSON.stringify(poolConfig, null, 2) + "\n";
  fs.writeFileSync(OUT_FILE, serializedConfig);
  const frontendConfig = path.join(__dirname, "..", "app", "public", "devnet-pool.json");
  fs.mkdirSync(path.dirname(frontendConfig), { recursive: true });
  fs.writeFileSync(frontendConfig, serializedConfig);
  console.log("\n[4/4] Адреса сохранены в", OUT_FILE, "и", frontendConfig);
  console.log("\nГотово. Пул виден на https://explorer.solana.com/address/" + poolId + "?cluster=devnet");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
