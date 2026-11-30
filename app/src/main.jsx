import React, { useCallback, useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { AnchorProvider, BN, Program } from "@coral-xyz/anchor";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createInitializeMintInstruction,
  createMintToInstruction,
  getAssociatedTokenAddressSync,
  MintLayout,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
} from "@solana/web3.js";
import Decimal from "decimal.js";
import {
  DEVNET_PROGRAM_ID,
  DEV_API_URLS,
  getPdaExBitmapAccount,
  getPdaPersonalPositionAddress,
  getPdaTickArrayAddress,
  PoolUtils,
  Raydium,
  TickUtils,
  TxVersion,
} from "@raydium-io/raydium-sdk-v2";
import idl from "../../target/idl/simple_vault.json";
import "./style.css";

const RPC_URL = import.meta.env.VITE_DEVNET_RPC || "https://api.devnet.solana.com";
const PROGRAM_ID = new PublicKey(
  import.meta.env.VITE_PROGRAM_ID || "4PPLZTotyH2iS6LDxbRaN1JovUb9b1ZRpPAnjJLhSBsB"
);
const DEVNET_GENESIS_HASH = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const CLMM_PROGRAM_ID = DEVNET_PROGRAM_ID.CLMM_PROGRAM_ID;
const MEMO_PROGRAM_ID = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
const TICK_SPACING = 60;
const TOKEN_DECIMALS = 6;
const DEMO_TOKEN_SUPPLY = 1_000_000;
const COMPUTE_LIMIT = ComputeBudgetProgram.setComputeUnitLimit({ units: 1_000_000 });
const connection = new Connection(RPC_URL, "confirmed");
const emptyConfig = { tokenA: "", tokenB: "", poolId: "" };

function publicKeyOrNull(value) {
  if (!value) return null;
  try {
    return new PublicKey(value);
  } catch {
    return null;
  }
}

function derive(programId, seed, ...keys) {
  return PublicKey.findProgramAddressSync(
    [new TextEncoder().encode(seed), ...keys.map((key) => key.toBuffer())],
    programId
  )[0];
}

function amountToBaseUnits(value, decimals = 6, allowZero = false) {
  const text = String(value).trim();
  if (!/^\d+(\.\d+)?$/.test(text)) throw new Error("Введите положительную сумму.");
  const [whole, fraction = ""] = text.split(".");
  if (fraction.length > decimals) throw new Error(`Допустимо не более ${decimals} знаков после запятой.`);
  const padded = (fraction + "0".repeat(decimals)).slice(0, decimals);
  const amount = BigInt(whole) * 10n ** BigInt(decimals) + BigInt(padded || "0");
  if (amount < 0n || (amount === 0n && !allowZero)) throw new Error("Сумма должна быть больше нуля.");
  return new BN(amount.toString());
}

function amountFromBaseUnits(value, decimals = 6) {
  const raw = BigInt(value?.toString?.() ?? value ?? 0);
  const unit = 10n ** BigInt(decimals);
  const fraction = (raw % unit).toString().padStart(decimals, "0").replace(/0+$/, "");
  return fraction ? `${raw / unit}.${fraction}` : raw.toString() === "0" ? "0" : (raw / unit).toString();
}

function errorText(error) {
  const logs = error?.simulationResponse?.logs || error?.logs || error?.error?.logs;
  const details = Array.isArray(logs) ? logs.slice(-8).join("\n") : "";
  const message = error?.error?.errorMessage || error?.message || error?.msg;
  if (message && message !== "Error") return details ? `${message}\n${details}` : message;
  return details || String(error);
}

function writable(pubkey) {
  return { pubkey, isSigner: false, isWritable: true };
}

function App() {
  const [wallet, setWallet] = useState(null);
  const [program, setProgram] = useState(null);
  const [config, setConfig] = useState(() => {
    try {
      return { ...emptyConfig, ...JSON.parse(localStorage.getItem("liquidity-vault-config") || "{}") };
    } catch {
      return emptyConfig;
    }
  });
  const [vault, setVault] = useState(null);
  const [pending, setPending] = useState(null);
  const [poolSetup, setPoolSetup] = useState(null);
  const [busy, setBusy] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [depositAmount, setDepositAmount] = useState("");
  const [withdrawAmount, setWithdrawAmount] = useState("");
  const [swapAmount, setSwapAmount] = useState("");
  const [minSwapOut, setMinSwapOut] = useState("");
  const [swapDirection, setSwapDirection] = useState("a-to-b");
  const [swapAll, setSwapAll] = useState(false);
  const [positionAmounts, setPositionAmounts] = useState({ token0: "", token1: "" });
  const [positionMinimums, setPositionMinimums] = useState({ token0: "", token1: "" });
  const [ticks, setTicks] = useState(() => {
    try {
      return { lower: "-1200", upper: "1200", ...JSON.parse(localStorage.getItem("liquidity-vault-ticks") || "{}") };
    } catch {
      return { lower: "-1200", upper: "1200" };
    }
  });

  const tokenA = useMemo(() => publicKeyOrNull(config.tokenA), [config.tokenA]);
  const tokenB = useMemo(() => publicKeyOrNull(config.tokenB), [config.tokenB]);
  const poolId = useMemo(() => publicKeyOrNull(config.poolId), [config.poolId]);
  const connected = Boolean(wallet?.publicKey && program);
  const poolConfigured = Boolean(tokenA && tokenB && poolId);
  const poolSetupStepLabel = {
    "create-mints": "создать mint-аккаунты",
    "mint-tokens": "выпустить тестовые токены",
    "create-pool": "создать Raydium-пул",
    "add-liquidity": "добавить стартовую ликвидность",
  }[poolSetup?.phase];
  const refreshHint = !connected
    ? "Откройте страницу в браузере с Phantom и подключите кошелёк."
    : !tokenA
      ? "Сначала укажите mint TOKEN_A. Его адрес появится после создания Devnet-пула."
      : "";
  const isAdmin = Boolean(wallet?.publicKey && vault?.account?.admin?.equals(wallet.publicKey));
  const hasPair = Boolean(vault && !vault.account.tokenMintB.equals(PublicKey.default));
  const hasPosition = Boolean(vault && !vault.account.positionNftMint.equals(PublicKey.default));

  useEffect(() => {
    fetch("/devnet-pool.json")
      .then((response) => {
        if (!response.ok || !response.headers.get("content-type")?.includes("application/json")) return null;
        return response.json();
      })
      .then((pool) => {
        if (!pool) return;
        setConfig((current) => {
          const next = {
            tokenA: current.tokenA || pool.tokenA || "",
            tokenB: current.tokenB || pool.tokenB || "",
            poolId: current.poolId || pool.poolId || "",
          };
          localStorage.setItem("liquidity-vault-config", JSON.stringify(next));
          return next;
        });
      })
      .catch((cause) => setError(errorText(cause)));
  }, []);

  const setAddress = (key, value) => {
    setPending(null);
    if (key === "tokenA") setVault(null);
    setConfig((current) => {
      const next = { ...current, [key]: value.trim() };
      localStorage.setItem("liquidity-vault-config", JSON.stringify(next));
      return next;
    });
  };

  const refresh = useCallback(async (activeProgram = program, owner = wallet?.publicKey) => {
    if (!activeProgram || !tokenA) return;
    const state = derive(activeProgram.programId, "vault", tokenA);
    const account = await activeProgram.account.vaultState.fetchNullable(state);
    if (!account) {
      setVault(null);
      return;
    }
    const next = { address: state, account, cardAddress: null, cardExists: false, shareBalance: "0" };
    if (owner) {
      next.cardAddress = derive(activeProgram.programId, "user_card", state, owner);
      next.cardExists = Boolean(await activeProgram.account.userCard.fetchNullable(next.cardAddress));
      const shareMint = derive(activeProgram.programId, "share_mint", tokenA);
      const shareAddress = getAssociatedTokenAddressSync(shareMint, owner);
      if (await connection.getAccountInfo(shareAddress)) {
        next.shareBalance = (await connection.getTokenAccountBalance(shareAddress)).value.amount;
      }
    }
    setVault(next);
  }, [program, tokenA, wallet?.publicKey]);

  const connect = async () => {
    setError("");
    const adapter = window.solana;
    if (!adapter?.isPhantom) {
      setError("Phantom не обнаружен в этом окне. Откройте страницу в браузере, где установлено расширение Phantom.");
      return;
    }
    try {
      if (await connection.getGenesisHash() !== DEVNET_GENESIS_HASH) {
        throw new Error("RPC endpoint is not Solana Devnet; no wallet connection or transaction will be started.");
      }
      await adapter.connect();
      const anchorWallet = {
        publicKey: adapter.publicKey,
        signTransaction: (transaction) => adapter.signTransaction(transaction),
        signAllTransactions: (transactions) => adapter.signAllTransactions(transactions),
      };
      const provider = new AnchorProvider(connection, anchorWallet, {
        commitment: "confirmed",
        preflightCommitment: "confirmed",
      });
      const activeProgram = new Program({ ...idl, address: PROGRAM_ID.toBase58() }, provider);
      setWallet(adapter);
      setProgram(activeProgram);
      await refresh(activeProgram, adapter.publicKey);
      setNotice("Кошелёк подключён. Проверьте, что в кошельке выбрана сеть Devnet.");
    } catch (cause) {
      setError(errorText(cause));
    }
  };

  const preview = async (label, summary, build, simulate = (builder) => builder.simulate()) => {
    setBusy("preview");
    setError("");
    setNotice("");
    setPending(null);
    try {
      const builder = await build();
      await simulate(builder);
      setPending({ label, summary, builder });
      setNotice("Симуляция успешна. Проверьте параметры операции ниже и подтвердите её в кошельке.");
    } catch (cause) {
      setError(`Симуляция не прошла: ${errorText(cause)}`);
    } finally {
      setBusy("");
    }
  };

  const confirmPending = async () => {
    if (!pending) return;
    setBusy("send");
    setError("");
    try {
      const signature = pending.sendTransaction
        ? await pending.sendTransaction()
        : await pending.builder.rpc({ commitment: "confirmed" });
      setNotice(`${pending.label}: https://explorer.solana.com/tx/${signature}?cluster=devnet`);
      setPending(null);
      if (pending.afterConfirmed) {
        await pending.afterConfirmed(signature);
      } else {
        await refresh(program, wallet?.publicKey);
      }
    } catch (cause) {
      const message = errorText(cause);
      setPending(null);
      setError(/blockhash not found|block height exceeded/i.test(message)
        ? "Срок действия симуляции истёк. Старую транзакцию не подтверждайте повторно. Сначала проверьте историю Phantom, затем заново запустите текущий шаг для новой симуляции."
        : message);
    } finally {
      setBusy("");
    }
  };

  const queueWalletTransaction = async ({ label, summary, transaction, signers = [], programs, afterConfirmed }) => {
    setBusy("preview");
    setError("");
    setNotice("");
    setPending(null);
    try {
      if (!connected || typeof wallet?.signTransaction !== "function") {
        throw new Error("Сначала подключите Phantom в этом браузере.");
      }

      const latestBlockhash = await connection.getLatestBlockhash("confirmed");
      transaction.feePayer = wallet.publicKey;
      transaction.recentBlockhash = latestBlockhash.blockhash;
      if (signers.length) transaction.partialSign(...signers);

      const simulation = await connection.simulateTransaction(transaction);
      if (simulation.value.err) {
        const logs = simulation.value.logs?.slice(-6).join("\n") || "";
        throw new Error(`Симуляция не прошла: ${JSON.stringify(simulation.value.err)}${logs ? `\n${logs}` : ""}`);
      }

      const fee = await connection.getFeeForMessage(transaction.compileMessage(), "confirmed");
      setPending({
        label,
        summary,
        feePayer: wallet.publicKey.toBase58(),
        feeLamports: fee.value,
        programs,
        afterConfirmed,
        sendTransaction: async () => {
          const ensureBlockhashValid = async () => {
            const blockHeight = await connection.getBlockHeight("confirmed");
            if (blockHeight > latestBlockhash.lastValidBlockHeight) {
              throw new Error("Blockhash not found: срок действия симуляции истёк.");
            }
          };
          await ensureBlockhashValid();
          const signedTransaction = await wallet.signTransaction(transaction);
          if (signers.length) signedTransaction.partialSign(...signers);
          await ensureBlockhashValid();
          const signature = await connection.sendRawTransaction(signedTransaction.serialize(), {
            skipPreflight: false,
            preflightCommitment: "confirmed",
          });
          const confirmation = await connection.confirmTransaction({
            signature,
            ...latestBlockhash,
          }, "confirmed");
          if (confirmation.value.err) {
            throw new Error(`Транзакция ${signature} завершилась ошибкой: ${JSON.stringify(confirmation.value.err)}`);
          }
          return signature;
        },
      });
      setNotice("Симуляция успешна. Проверьте сумму, комиссию и подтвердите транзакцию в Phantom.");
      return true;
    } catch (cause) {
      setError(errorText(cause));
      return false;
    } finally {
      setBusy("");
    }
  };

  const savePoolConfig = (next) => {
    localStorage.setItem("liquidity-vault-config", JSON.stringify(next));
    setConfig(next);
  };

  const prepareMintAccounts = async (setup) => {
    const rent = await connection.getMinimumBalanceForRentExemption(MintLayout.span);
    const transaction = new Transaction();
    for (const mint of [setup.mintA, setup.mintB]) {
      transaction.add(
        SystemProgram.createAccount({
          fromPubkey: wallet.publicKey,
          newAccountPubkey: mint.publicKey,
          lamports: rent,
          space: MintLayout.span,
          programId: TOKEN_PROGRAM_ID,
        }),
        createInitializeMintInstruction(mint.publicKey, TOKEN_DECIMALS, wallet.publicKey, null, TOKEN_PROGRAM_ID)
      );
    }
    await queueWalletTransaction({
      label: "Создать два тестовых токена",
      summary: `Создать mint TOKEN_A ${setup.mintA.publicKey.toBase58()} и TOKEN_B ${setup.mintB.publicKey.toBase58()}. Следующим шагом на оба mint будет выпущено по ${DEMO_TOKEN_SUPPLY.toLocaleString("en-US")} тестовых токенов.`,
      transaction,
      signers: [setup.mintA, setup.mintB],
      programs: ["System Program", "SPL Token"],
      afterConfirmed: async () => {
        const next = {
          ...setup,
          mintA: setup.mintA.publicKey,
          mintB: setup.mintB.publicKey,
          phase: "mint-tokens",
        };
        setPoolSetup(next);
        await prepareTestTokens(next);
      },
    });
  };

  const prepareTestTokens = async (setup) => {
    const tokenAmount = BigInt(DEMO_TOKEN_SUPPLY) * 10n ** BigInt(TOKEN_DECIMALS);
    const ataA = getAssociatedTokenAddressSync(setup.mintA, wallet.publicKey);
    const ataB = getAssociatedTokenAddressSync(setup.mintB, wallet.publicKey);
    const transaction = new Transaction().add(
      createAssociatedTokenAccountIdempotentInstruction(wallet.publicKey, ataA, wallet.publicKey, setup.mintA),
      createAssociatedTokenAccountIdempotentInstruction(wallet.publicKey, ataB, wallet.publicKey, setup.mintB),
      createMintToInstruction(setup.mintA, ataA, wallet.publicKey, tokenAmount, [], TOKEN_PROGRAM_ID),
      createMintToInstruction(setup.mintB, ataB, wallet.publicKey, tokenAmount, [], TOKEN_PROGRAM_ID)
    );
    await queueWalletTransaction({
      label: "Выпустить тестовые токены",
      summary: `Зачислить на адрес Phantom ${wallet.publicKey.toBase58()} по ${DEMO_TOKEN_SUPPLY.toLocaleString("en-US")} TOKEN_A и TOKEN_B. Это тестовые SPL-токены без рыночной стоимости.`,
      transaction,
      programs: ["Associated Token Program", "SPL Token"],
      afterConfirmed: async () => {
        const next = { ...setup, phase: "create-pool" };
        setPoolSetup(next);
        await prepareRaydiumPool(next);
      },
    });
  };

  const prepareRaydiumPool = async (setup) => {
    const token = (mint) => ({
      address: mint.toBase58(),
      programId: TOKEN_PROGRAM_ID.toBase58(),
      decimals: TOKEN_DECIMALS,
    });
    const { transaction, signers, extInfo } = await setup.raydium.clmm.createPool({
      programId: CLMM_PROGRAM_ID,
      mint1: token(setup.mintA),
      mint2: token(setup.mintB),
      ammConfig: {
        ...setup.ammConfig,
        id: new PublicKey(setup.ammConfig.id),
        fundOwner: "",
        description: "",
      },
      initialPrice: new Decimal(1),
      txVersion: TxVersion.LEGACY,
    });
    const next = {
      ...setup,
      poolId: new PublicKey(extInfo.address.id),
      phase: "add-liquidity",
    };
    await queueWalletTransaction({
      label: "Создать Raydium CLMM-пул",
      summary: `Создать пул TOKEN_A/TOKEN_B по начальной цене 1:1, tick spacing ${TICK_SPACING}. Адрес пула: ${next.poolId.toBase58()}. Возможна отдельная плата за аренду создаваемых аккаунтов.`,
      transaction,
      signers,
      programs: ["Raydium CLMM", "SPL Token", "System Program"],
      afterConfirmed: async (signature) => {
        const withPoolTx = { ...next, poolTx: signature };
        setPoolSetup(withPoolTx);
        await prepareInitialLiquidity(withPoolTx);
      },
    });
  };

  const prepareInitialLiquidity = async (setup) => {
    const { poolInfo, poolKeys } = await setup.raydium.clmm.getPoolInfoFromRpc(setup.poolId.toBase58());
    const tickAt = (price) =>
      TickUtils.getPriceAndTick({ poolInfo, price: new Decimal(price), baseIn: true }).tick;
    const liquidity = await setup.raydium.clmm.openPositionFromBase({
      poolInfo,
      poolKeys,
      tickLower: tickAt(0.5),
      tickUpper: tickAt(2),
      base: "MintA",
      baseAmount: new BN(10_000 * 10 ** TOKEN_DECIMALS),
      otherAmountMax: new BN(20_000 * 10 ** TOKEN_DECIMALS),
      ownerInfo: { useSOLBalance: false },
      nft2022: true,
      txVersion: TxVersion.LEGACY,
    });
    await queueWalletTransaction({
      label: "Добавить стартовую ликвидность",
      summary: `Открыть стартовую CLMM-позицию в диапазоне 0.5–2: до 10 000 TOKEN_A и 20 000 TOKEN_B. Токены будут размещены в пуле, а не в vault.`,
      transaction: liquidity.transaction,
      signers: liquidity.signers,
      programs: ["Raydium CLMM", "SPL Token", "Token-2022"],
      afterConfirmed: async (signature) => {
        savePoolConfig({
          tokenA: setup.mintA.toBase58(),
          tokenB: setup.mintB.toBase58(),
          poolId: setup.poolId.toBase58(),
        });
        localStorage.setItem("devnet-pool.json", JSON.stringify({
          cluster: "devnet",
          clmmProgram: CLMM_PROGRAM_ID.toBase58(),
          tokenA: setup.mintA.toBase58(),
          tokenB: setup.mintB.toBase58(),
          poolId: setup.poolId.toBase58(),
          ammConfig: setup.ammConfig.id.toString(),
          tx: setup.poolTx,
          liquidityTx: signature,
        }));
        setPoolSetup(null);
        setNotice("Готово: тестовые токены и пул созданы. Теперь нажмите «Создать vault»; адреса уже заполнены.");
        await refresh(program, wallet.publicKey);
      },
    });
  };

  const continuePoolSetup = async () => {
    if (!poolSetup) {
      setError("Сначала начните создание тестового пула.");
      return;
    }
    setError("");
    setBusy("setup");
    try {
      if (poolSetup.phase === "create-mints") await prepareMintAccounts(poolSetup);
      else if (poolSetup.phase === "mint-tokens") await prepareTestTokens(poolSetup);
      else if (poolSetup.phase === "create-pool") await prepareRaydiumPool(poolSetup);
      else if (poolSetup.phase === "add-liquidity") await prepareInitialLiquidity(poolSetup);
      else throw new Error("Неизвестный шаг настройки пула.");
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy("");
    }
  };

  const startPoolSetup = async () => {
    if (!connected || typeof wallet?.signTransaction !== "function") {
      setError("Сначала подключите Phantom в этом браузере.");
      return;
    }
    if (poolConfigured) {
      setError("Адреса mint и пула уже настроены. Повторный запуск создаст другой пул.");
      return;
    }
    if (poolSetup) {
      await continuePoolSetup();
      return;
    }

    setBusy("setup");
    setError("");
    setNotice("");
    try {
      if (await connection.getGenesisHash() !== DEVNET_GENESIS_HASH) {
        throw new Error("RPC подключён не к Solana Devnet. Настройка остановлена.");
      }
      const raydium = await Raydium.load({
        owner: wallet.publicKey,
        connection,
        cluster: "devnet",
        disableFeatureCheck: true,
        disableLoadToken: true,
        urlConfigs: DEV_API_URLS,
      });
      const configs = await raydium.api.getClmmConfigs();
      const ammConfig = configs.find((item) => item.tickSpacing === TICK_SPACING);
      if (!ammConfig) throw new Error(`Raydium Devnet не вернул конфигурацию с tick spacing ${TICK_SPACING}.`);
      const setup = {
        raydium,
        ammConfig,
        mintA: Keypair.generate(),
        mintB: Keypair.generate(),
        phase: "create-mints",
      };
      setPoolSetup(setup);
      await prepareMintAccounts(setup);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy("");
    }
  };

  const requireReady = ({ admin = false, pair = false } = {}) => {
    if (!connected) throw new Error("Сначала подключите кошелёк.");
    if (!tokenA) throw new Error("Укажите корректный mint TOKEN_A.");
    if (!vault) throw new Error("Сначала создайте vault.");
    if (admin && !isAdmin) throw new Error("Операцию может выполнить только администратор этого vault.");
    if (pair && (!tokenB || !poolId)) throw new Error("Укажите корректные mint TOKEN_B и Raydium pool ID.");
  };

  const initializeVault = () => preview("Vault создан", `Создать vault для TOKEN_A ${config.tokenA}`, async () => {
    if (!connected || !tokenA) throw new Error("Подключите кошелёк и укажите корректный mint TOKEN_A.");
    const state = derive(program.programId, "vault", tokenA);
    return program.methods.initializeVault().accounts({
      vaultState: state,
      vaultTokenAccount: derive(program.programId, "vault_tokens", tokenA),
      shareMint: derive(program.programId, "share_mint", tokenA),
      tokenMint: tokenA,
      admin: wallet.publicKey,
      tokenProgram: TOKEN_PROGRAM_ID,
    });
  });

  const createCard = () => preview("Карточка создана", `Создать пользовательскую карточку для ${wallet?.publicKey?.toBase58()}`, async () => {
    requireReady();
    return program.methods.createUserCard().accounts({
      vaultState: vault.address,
      userCard: derive(program.programId, "user_card", vault.address, wallet.publicKey),
      user: wallet.publicKey,
    });
  });

  const deposit = () => preview("Депозит выполнен", `Внести ${depositAmount} TOKEN_A в vault`, async () => {
    requireReady();
    const shareMint = derive(program.programId, "share_mint", tokenA);
    const tokenAccount = getAssociatedTokenAddressSync(tokenA, wallet.publicKey);
    const shareAccount = getAssociatedTokenAddressSync(shareMint, wallet.publicKey);
    return program.methods.deposit(amountToBaseUnits(depositAmount)).accounts({
      vaultState: vault.address,
      userCard: derive(program.programId, "user_card", vault.address, wallet.publicKey),
      vaultTokenAccount: derive(program.programId, "vault_tokens", tokenA),
      shareMint,
      userTokenAccount: tokenAccount,
      userShareAccount: shareAccount,
      user: wallet.publicKey,
      tokenProgram: TOKEN_PROGRAM_ID,
    }).preInstructions([
      createAssociatedTokenAccountIdempotentInstruction(wallet.publicKey, tokenAccount, wallet.publicKey, tokenA),
      createAssociatedTokenAccountIdempotentInstruction(wallet.publicKey, shareAccount, wallet.publicKey, shareMint),
    ]);
  });

  const withdraw = () => preview("Вывод выполнен", `Сжечь ${withdrawAmount} shares и вернуть TOKEN_A`, async () => {
    requireReady();
    const shareMint = derive(program.programId, "share_mint", tokenA);
    const tokenAccount = getAssociatedTokenAddressSync(tokenA, wallet.publicKey);
    const shareAccount = getAssociatedTokenAddressSync(shareMint, wallet.publicKey);
    return program.methods.withdraw(amountToBaseUnits(withdrawAmount)).accounts({
      vaultState: vault.address,
      userCard: derive(program.programId, "user_card", vault.address, wallet.publicKey),
      vaultTokenAccount: derive(program.programId, "vault_tokens", tokenA),
      shareMint,
      userTokenAccount: tokenAccount,
      userShareAccount: shareAccount,
      user: wallet.publicKey,
      tokenProgram: TOKEN_PROGRAM_ID,
    }).preInstructions([
      createAssociatedTokenAccountIdempotentInstruction(wallet.publicKey, tokenAccount, wallet.publicKey, tokenA),
      createAssociatedTokenAccountIdempotentInstruction(wallet.publicKey, shareAccount, wallet.publicKey, shareMint),
    ]);
  });

  const addPair = () => preview("TOKEN_B подключён", `Добавить TOKEN_B ${config.tokenB} в vault`, async () => {
    requireReady({ admin: true });
    if (!tokenB) throw new Error("Укажите корректный mint TOKEN_B.");
    return program.methods.addPairToken().accounts({
      vaultState: vault.address,
      tokenMintB: tokenB,
      vaultTokenAccountB: derive(program.programId, "vault_tokens_b", tokenA),
      admin: wallet.publicKey,
      tokenProgram: TOKEN_PROGRAM_ID,
    });
  });

  const loadPool = async () => {
    requireReady({ admin: true, pair: true });
    const raydium = await Raydium.load({
      owner: wallet.publicKey,
      connection,
      cluster: "devnet",
      disableFeatureCheck: true,
      disableLoadToken: true,
      urlConfigs: DEV_API_URLS,
    });
    const data = await raydium.clmm.getPoolInfoFromRpc(poolId.toBase58());
    const pair = [data.poolInfo.mintA.address, data.poolInfo.mintB.address].sort();
    const expected = [tokenA.toBase58(), tokenB.toBase58()].sort();
    if (pair[0] !== expected[0] || pair[1] !== expected[1]) {
      throw new Error("Пул не соответствует указанным TOKEN_A и TOKEN_B.");
    }
    return { raydium, ...data };
  };

  const swap = () => preview("Swap выполнен", `Обменять ${swapAmount} токенов; минимум на выходе ${minSwapOut}`, async () => {
    requireReady({ admin: true, pair: true });
    const aToB = swapDirection === "a-to-b";
    const inputVaultAddress = derive(program.programId, aToB ? "vault_tokens" : "vault_tokens_b", tokenA);
    const inputVaultInfo = await connection.getAccountInfo(inputVaultAddress, "confirmed");
    if (!inputVaultInfo) {
      throw new Error(`В vault нет счёта ${aToB ? "TOKEN_A" : "TOKEN_B"}. Сначала внесите токены в vault.`);
    }
    const availableBalance = new BN((await connection.getTokenAccountBalance(inputVaultAddress, "confirmed")).value.amount);
    if (availableBalance.isZero()) {
      throw new Error(`В vault нет ${aToB ? "TOKEN_A" : "TOKEN_B"}. Сначала внесите токены в vault.`);
    }
    const amountIn = swapAll
      ? new BN("18446744073709551615")
      : amountToBaseUnits(swapAmount);
    if (!swapAll && amountIn.gt(availableBalance)) {
      throw new Error(`В vault доступно только ${amountFromBaseUnits(availableBalance)} ${aToB ? "TOKEN_A" : "TOKEN_B"}. Уменьшите сумму.`);
    }
    const minOut = amountToBaseUnits(minSwapOut);
    const { raydium, poolInfo, poolKeys, computePoolInfo, tickData } = await loadPool();
    const inputMint = aToB ? tokenA : tokenB;
    const outputMint = aToB ? tokenB : tokenA;
    const quoteAmount = swapAll ? availableBalance : amountIn;
    if (quoteAmount.isZero()) throw new Error("В vault нет токенов выбранного направления.");
    const tokenOut = poolInfo.mintA.address === inputMint.toBase58() ? poolInfo.mintB : poolInfo.mintA;
    const quote = PoolUtils.computeAmountOutFormat({
      poolInfo: computePoolInfo,
      tickArrayCache: tickData[poolId.toBase58()],
      amountIn: quoteAmount,
      tokenOut,
      slippage: 0.01,
      epochInfo: await raydium.fetchEpochInfo(),
    });
    const poolVault = (mint) => new PublicKey(
      poolInfo.mintA.address === mint.toBase58() ? poolKeys.vault.A : poolKeys.vault.B
    );
    const builder = program.methods.swap(amountIn, minOut, aToB).accounts({
      admin: wallet.publicKey,
      vaultState: vault.address,
      vaultTokenAccount: derive(program.programId, "vault_tokens", tokenA),
      vaultTokenAccountB: derive(program.programId, "vault_tokens_b", tokenA),
      ammConfig: new PublicKey(poolKeys.config.id),
      poolState: poolId,
      inputVault: poolVault(inputMint),
      outputVault: poolVault(outputMint),
      observationState: computePoolInfo.observationId,
      inputVaultMint: inputMint,
      outputVaultMint: outputMint,
      clmmProgram: CLMM_PROGRAM_ID,
      tokenProgram: TOKEN_PROGRAM_ID,
      tokenProgram2022: TOKEN_2022_PROGRAM_ID,
      memoProgram: MEMO_PROGRAM_ID,
    });
    return builder.remainingAccounts([
      writable(getPdaExBitmapAccount(CLMM_PROGRAM_ID, poolId).publicKey),
      ...quote.remainingAccounts.map(writable),
    ]).preInstructions([COMPUTE_LIMIT]);
  });

  const positionTicks = () => {
    const lower = Number(ticks.lower);
    const upper = Number(ticks.upper);
    if (!Number.isInteger(lower) || !Number.isInteger(upper) || lower >= upper) {
      throw new Error("Проверьте границы тиков: нижний должен быть меньше верхнего.");
    }
    if (lower % TICK_SPACING !== 0 || upper % TICK_SPACING !== 0) {
      throw new Error(`Границы тиков должны делиться на ${TICK_SPACING} для этого пула.`);
    }
    return { lower, upper };
  };

  const openPosition = () => {
    const nftMint = Keypair.generate();
    return preview("CLMM-позиция открыта", `Открыть позицию TOKEN_A/TOKEN_B в диапазоне [${ticks.lower}, ${ticks.upper}]`, async () => {
      requireReady({ admin: true, pair: true });
      const { lower, upper } = positionTicks();
      const amount0 = positionAmounts.token0 ? amountToBaseUnits(positionAmounts.token0) : new BN(0);
      const amount1 = positionAmounts.token1 ? amountToBaseUnits(positionAmounts.token1) : new BN(0);
      if (amount0.isZero() && amount1.isZero()) throw new Error("Укажите положительный максимум хотя бы для одного токена.");
      const { poolInfo, poolKeys } = await loadPool();
      const tickLowerStart = TickUtils.getTickArrayStartIndexByTick(lower, TICK_SPACING);
      const tickUpperStart = TickUtils.getTickArrayStartIndexByTick(upper, TICK_SPACING);
      const builder = program.methods.openPosition(
        lower, upper, tickLowerStart, tickUpperStart, amount0, amount1, !amount0.isZero()
      ).accounts({
        admin: wallet.publicKey,
        vaultState: vault.address,
        vaultTokenAccount: derive(program.programId, "vault_tokens", tokenA),
        vaultTokenAccountB: derive(program.programId, "vault_tokens_b", tokenA),
        poolState: poolId,
        positionNftMint: nftMint.publicKey,
        positionNftAccount: getAssociatedTokenAddressSync(nftMint.publicKey, vault.address, true, TOKEN_2022_PROGRAM_ID),
        personalPosition: getPdaPersonalPositionAddress(CLMM_PROGRAM_ID, nftMint.publicKey).publicKey,
        tickArrayLower: getPdaTickArrayAddress(CLMM_PROGRAM_ID, poolId, tickLowerStart).publicKey,
        tickArrayUpper: getPdaTickArrayAddress(CLMM_PROGRAM_ID, poolId, tickUpperStart).publicKey,
        tokenVault0: new PublicKey(poolKeys.vault.A),
        tokenVault1: new PublicKey(poolKeys.vault.B),
        vault0Mint: new PublicKey(poolInfo.mintA.address),
        vault1Mint: new PublicKey(poolInfo.mintB.address),
        clmmProgram: CLMM_PROGRAM_ID,
      }).remainingAccounts([
        writable(getPdaExBitmapAccount(CLMM_PROGRAM_ID, poolId).publicKey),
      ]).preInstructions([COMPUTE_LIMIT]).signers([nftMint]);
      localStorage.setItem("liquidity-vault-ticks", JSON.stringify(ticks));
      return builder;
    }, async (builder) => {
      const transaction = await builder.transaction();
      transaction.feePayer = wallet.publicKey;
      transaction.recentBlockhash = (await connection.getLatestBlockhash("confirmed")).blockhash;
      transaction.partialSign(nftMint);
      const simulation = await connection.simulateTransaction(transaction);
      if (simulation.value.err) {
        const logs = simulation.value.logs?.slice(-8).join("\n") || "";
        throw new Error(`Симуляция не прошла: ${JSON.stringify(simulation.value.err)}${logs ? `\n${logs}` : ""}`);
      }
    });
  };

  const positionBuilder = async (action, min0 = new BN(0), min1 = new BN(0)) => {
    requireReady({ admin: true, pair: true });
    const mint = vault.account.positionNftMint;
    if (mint.equals(PublicKey.default)) throw new Error("В этом vault нет открытой позиции.");
    const { lower, upper } = positionTicks();
    const { poolInfo, poolKeys } = await loadPool();
    const lowerStart = TickUtils.getTickArrayStartIndexByTick(lower, TICK_SPACING);
    const upperStart = TickUtils.getTickArrayStartIndexByTick(upper, TICK_SPACING);
    const accounts = {
      admin: wallet.publicKey,
      vaultState: vault.address,
      vaultTokenAccount: derive(program.programId, "vault_tokens", tokenA),
      vaultTokenAccountB: derive(program.programId, "vault_tokens_b", tokenA),
      poolState: poolId,
      positionNftMint: mint,
      positionNftAccount: getAssociatedTokenAddressSync(mint, vault.address, true, TOKEN_2022_PROGRAM_ID),
      personalPosition: getPdaPersonalPositionAddress(CLMM_PROGRAM_ID, mint).publicKey,
      tokenVault0: new PublicKey(poolKeys.vault.A),
      tokenVault1: new PublicKey(poolKeys.vault.B),
      tickArrayLower: getPdaTickArrayAddress(CLMM_PROGRAM_ID, poolId, lowerStart).publicKey,
      tickArrayUpper: getPdaTickArrayAddress(CLMM_PROGRAM_ID, poolId, upperStart).publicKey,
      vault0Mint: new PublicKey(poolInfo.mintA.address),
      vault1Mint: new PublicKey(poolInfo.mintB.address),
      clmmProgram: CLMM_PROGRAM_ID,
      tokenProgram: TOKEN_PROGRAM_ID,
      tokenProgram2022: TOKEN_2022_PROGRAM_ID,
      memoProgram: MEMO_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    };
    const builder = action === "collect"
      ? program.methods.collectFees().accounts(accounts)
      : program.methods.closePosition(min0, min1).accounts(accounts);
    return builder.remainingAccounts([
      writable(getPdaExBitmapAccount(CLMM_PROGRAM_ID, poolId).publicKey),
    ]).preInstructions([COMPUTE_LIMIT]);
  };

  const collectFees = () => preview("Комиссии собраны", `Собрать комиссии с позиции ${vault?.account?.positionNftMint?.toBase58?.()}`, () => positionBuilder("collect"));
  const closePosition = () => preview(
    "Позиция закрыта",
    `Закрыть CLMM-позицию; минимум ${positionMinimums.token0 || "0"} TOKEN_0 и ${positionMinimums.token1 || "0"} TOKEN_1`,
    () => {
      if (!positionMinimums.token0 && !positionMinimums.token1) {
        throw new Error("Укажите минимальный выход хотя бы для одного токена позиции.");
      }
      const min0 = positionMinimums.token0 ? amountToBaseUnits(positionMinimums.token0, 6, true) : new BN(0);
      const min1 = positionMinimums.token1 ? amountToBaseUnits(positionMinimums.token1, 6, true) : new BN(0);
      return positionBuilder("close", min0, min1);
    }
  );
  const syncVault = () => preview("Vault синхронизирован", "Обновить учёт TOKEN_A после закрытия позиции и обмена всего TOKEN_B", async () => {
    requireReady({ admin: true, pair: true });
    return program.methods.syncVault().accounts({
      admin: wallet.publicKey,
      vaultState: vault.address,
      vaultTokenAccount: derive(program.programId, "vault_tokens", tokenA),
      vaultTokenAccountB: derive(program.programId, "vault_tokens_b", tokenA),
    });
  });

  const changeTicks = (key, value) => {
    setPending(null);
    setTicks((current) => ({ ...current, [key]: value }));
  };

  return (
    <main className="shell">
      <header className="topbar">
        <a className="brand" href="#" aria-label="Liquidity Vault">
          <span className="brand-mark">L</span>
          <span>liquidity<span className="brand-light">vault</span></span>
        </a>
        <div className="topbar-right">
          <span className="network"><i /> SOLANA DEVNET</span>
          <button className="wallet-button" onClick={connect}>
            {connected ? `${wallet.publicKey.toBase58().slice(0, 4)}…${wallet.publicKey.toBase58().slice(-4)}` : "Подключить кошелёк"}
          </button>
        </div>
      </header>

      <section className="hero">
        <div className="hero-copy">
          <p className="eyebrow">NON-CUSTODIAL · ON-CHAIN</p>
          <h1>Ликвидность<br /><span>работает на вас.</span></h1>
          <p className="hero-text">Один vault для депозита, обмена через Raydium и управления концентрированной ликвидностью. Демо работает в Solana Devnet.</p>
          <div className="hero-actions">
            <a className="primary-link" href="#vault">Открыть vault <span>↘</span></a>
            <span className="hero-note">Каждая транзакция сначала симулируется</span>
          </div>
        </div>
        <div className="hero-visual" aria-hidden="true">
          <div className="orbit orbit-one" /><div className="orbit orbit-two" />
          <div className="visual-core"><span>LV</span><small>CAPITAL<br />IN MOTION</small></div>
          <div className="float-card float-top"><span>PAIR</span><b>TOKEN A / B</b></div>
          <div className="float-card float-bottom"><span>NETWORK</span><b>Solana · Devnet</b></div>
        </div>
      </section>

      <section className="metrics" aria-label="Возможности продукта">
        <div><span className="metric-label">01 / DEPOSIT</span><b>Внести актив</b><small>Получить долю vault в share-токенах</small></div>
        <div><span className="metric-label">02 / SWAP</span><b>Обменять через CLMM</b><small>Raydium pool с защитой min output</small></div>
        <div><span className="metric-label">03 / POSITION</span><b>Создать позицию</b><small>Диапазон цены, комиссии и выход</small></div>
      </section>

      <section className="workspace" id="vault">
        <div className="section-heading">
          <div><p className="eyebrow">YOUR POSITION</p><h2>Панель vault</h2></div>
          <button className="text-button" disabled={!connected || !tokenA || Boolean(busy)} onClick={() => refresh().catch((cause) => setError(errorText(cause)))}>Обновить данные <span>↻</span></button>
        </div>

        {refreshHint && <p className="refresh-hint">{refreshHint}</p>}
        {(notice || error) && <div className={`feedback ${error ? "feedback-error" : ""}`} role="status">{error || notice}</div>}
        {pending && <div className="confirm-card">
          <div>
            <span className="eyebrow">SIMULATION PASSED · DEVNET</span>
            <b>{pending.label}</b>
            <p>{pending.summary}</p>
            <small>Сеть: Devnet · Fee payer: {pending.feePayer || wallet?.publicKey?.toBase58()} · Программы: {pending.programs?.join(", ") || PROGRAM_ID.toBase58()}</small>
            {pending.feeLamports !== undefined && <small>{pending.feeLamports === null ? "Комиссию сети не удалось оценить; аренда аккаунтов также может потребовать SOL." : `Оценочная комиссия сети: ${(pending.feeLamports / 1e9).toFixed(6)} SOL. Аренда аккаунтов оплачивается отдельно.`}</small>}
            <small>Комиссия сети не включает аренду аккаунтов. Сверьте полный расход SOL и списание токенов в Phantom; если суммы не совпадают с описанием операции, отмените её.</small>
          </div>
          <div className="confirm-actions"><button className="action-button" onClick={confirmPending} disabled={Boolean(busy)}>{busy === "send" ? "Ожидаем кошелёк…" : "Подтвердить в кошельке"}</button><button className="subtle-button" onClick={() => setPending(null)} disabled={Boolean(busy)}>Отменить</button></div>
        </div>}

        <div className="dashboard-grid">
          <article className="panel vault-panel">
            <div className="panel-heading"><div><span className="panel-index">01</span><h3>Мой vault</h3></div><span className={`state-pill ${vault?.account?.inMarket ? "state-market" : ""}`}>{vault ? (vault.account.inMarket ? "IN MARKET" : "ACTIVE") : "NOT CREATED"}</span></div>
            <label className="field-label" htmlFor="token-a">Mint TOKEN_A <span>основной актив</span></label>
            <input id="token-a" className="address-input" value={config.tokenA} onChange={(event) => setAddress("tokenA", event.target.value)} placeholder="Адрес SPL mint" spellCheck="false" />
            <div className="balance-card">
              <span>АКТИВЫ VAULT · TOKEN_A</span>
              <strong>{vault ? amountFromBaseUnits(vault.account.totalTokens) : "—"}</strong>
              <small>Share-токенов выпущено: {vault ? amountFromBaseUnits(vault.account.totalShares) : "—"}</small>
            </div>
            {!vault ? <button className="action-button" disabled={!connected || !tokenA || Boolean(busy)} onClick={initializeVault}>{busy === "preview" ? "Симулируем…" : "Создать vault"}</button> :
              <div className="two-actions">
                <div className="action-box"><label className="field-label" htmlFor="deposit">Депозит · TOKEN_A</label><input id="deposit" value={depositAmount} onChange={(event) => { setDepositAmount(event.target.value); setPending(null); }} placeholder="0.00" inputMode="decimal" /><button onClick={deposit} disabled={!connected || !vault.cardExists || vault.account.inMarket || Boolean(busy)}>Симулировать депозит</button></div>
                <div className="action-box"><label className="field-label" htmlFor="withdraw">Вывод · shares</label><input id="withdraw" value={withdrawAmount} onChange={(event) => { setWithdrawAmount(event.target.value); setPending(null); }} placeholder="0.00" inputMode="decimal" /><button onClick={withdraw} disabled={!connected || !vault.cardExists || vault.account.inMarket || Boolean(busy)}>Симулировать вывод</button></div>
              </div>}
            <button className="subtle-button" onClick={createCard} disabled={!connected || !vault || vault.cardExists || Boolean(busy)}>{vault?.cardExists ? "Карточка пользователя создана" : "Создать мою карточку пользователя"}</button>
            <small className="wallet-hint">Ваши shares: {vault?.shareBalance ? amountFromBaseUnits(vault.shareBalance) : "—"} {isAdmin ? " · вы администратор vault" : ""}</small>
          </article>

          <article className="panel market-panel">
            <div className="panel-heading"><div><span className="panel-index">02</span><h3>Рынок и CLMM</h3></div><span className="state-pill">RAYDIUM</span></div>
            <label className="field-label" htmlFor="token-b">Mint TOKEN_B <span>токен пары</span></label>
            <input id="token-b" className="address-input" value={config.tokenB} onChange={(event) => setAddress("tokenB", event.target.value)} placeholder="Адрес второго SPL mint" spellCheck="false" />
            <label className="field-label field-spaced" htmlFor="pool">Raydium CLMM pool ID</label>
            <input id="pool" className="address-input" value={config.poolId} onChange={(event) => setAddress("poolId", event.target.value)} placeholder="Адрес пула" spellCheck="false" />
            {poolConfigured && !poolSetup ? <div className="setup-callout setup-ready">
              <b>Тестовая пара настроена</b>
              <p>Подключите TOKEN_B к vault и продолжайте сценарий ниже.</p>
            </div> : <div className="setup-callout">
              <b>{poolSetup ? "Настройка тестовой пары" : "Сначала создайте тестовую пару"}</b>
              <p>Создадутся два тестовых токена, Raydium CLMM-пул и стартовая ликвидность. Каждый шаг сначала симулируется, затем отдельно подтверждается в Phantom. Это реальные Devnet-транзакции и они расходуют SOL.</p>
              <button className="outline-button full-width" onClick={poolSetup ? continuePoolSetup : startPoolSetup} disabled={!connected || Boolean(busy) || Boolean(pending)}>
                {busy === "setup" ? "Подготавливаем шаг…" : busy === "preview" ? "Симулируем…" : poolSetup ? `Продолжить: ${poolSetupStepLabel}` : "Создать тестовые токены и пул"}
              </button>
            </div>}
            <div className="action-row"><button className="action-button" onClick={addPair} disabled={!connected || !vault || !tokenB || !isAdmin || hasPair || Boolean(busy)}>{hasPair ? "TOKEN_B подключён" : "Симулировать TOKEN_B"}</button></div>
            <div className="position-box">
              <div className="position-title"><span>SWAP · RAYDIUM CLMM</span><span>{vault?.account?.inMarket ? "IN MARKET" : "READY"}</span></div>
              <small>Swap использует баланс vault, а не Phantom. Сначала создайте карточку пользователя и внесите TOKEN_A.</small>
              <label className="field-label" htmlFor="swap-direction">Направление</label>
              <select id="swap-direction" className="address-input" value={swapDirection} onChange={(event) => { setSwapDirection(event.target.value); setPending(null); }}>
                <option value="a-to-b">TOKEN_A → TOKEN_B</option><option value="b-to-a">TOKEN_B → TOKEN_A</option>
              </select>
              <div className="two-actions"><div className="action-box"><label className="field-label" htmlFor="swap-in">Сумма входа</label><input id="swap-in" value={swapAmount} onChange={(event) => { setSwapAmount(event.target.value); setPending(null); }} placeholder="0.00" inputMode="decimal" disabled={swapAll} /></div><div className="action-box"><label className="field-label" htmlFor="swap-min">Мин. выход</label><input id="swap-min" value={minSwapOut} onChange={(event) => { setMinSwapOut(event.target.value); setPending(null); }} placeholder="0.00" inputMode="decimal" /></div></div>
              <label className="check-row"><input type="checkbox" checked={swapAll} onChange={(event) => { setSwapAll(event.target.checked); setPending(null); }} /> Обменять весь баланс входного токена</label>
              <button className="outline-button full-width" onClick={swap} disabled={!connected || !vault || !poolId || !isAdmin || Boolean(busy)}>Симулировать swap</button>
            </div>
            <div className="position-box">
              <div className="position-title"><span>CLMM POSITION</span><span>{!vault ? "NO VAULT" : hasPosition ? "OPEN" : "NO POSITION"}</span></div>
              <div className="range-fields"><label>Нижний tick<input value={ticks.lower} onChange={(event) => changeTicks("lower", event.target.value)} inputMode="numeric" /></label><label>Верхний tick<input value={ticks.upper} onChange={(event) => changeTicks("upper", event.target.value)} inputMode="numeric" /></label></div>
              <div className="range-fields"><label>Макс. TOKEN_0<input value={positionAmounts.token0} onChange={(event) => { setPositionAmounts((current) => ({ ...current, token0: event.target.value })); setPending(null); }} placeholder="0.00" inputMode="decimal" /></label><label>Макс. TOKEN_1<input value={positionAmounts.token1} onChange={(event) => { setPositionAmounts((current) => ({ ...current, token1: event.target.value })); setPending(null); }} placeholder="0.00" inputMode="decimal" /></label></div>
              <div className="range-fields"><label>Мин. TOKEN_0 при закрытии<input value={positionMinimums.token0} onChange={(event) => { setPositionMinimums((current) => ({ ...current, token0: event.target.value })); setPending(null); }} placeholder="0.00" inputMode="decimal" /></label><label>Мин. TOKEN_1 при закрытии<input value={positionMinimums.token1} onChange={(event) => { setPositionMinimums((current) => ({ ...current, token1: event.target.value })); setPending(null); }} placeholder="0.00" inputMode="decimal" /></label></div>
              <div className="action-row"><button className="outline-button" onClick={openPosition} disabled={!connected || !vault || !hasPair || hasPosition || !poolId || !isAdmin || Boolean(busy)}>Открыть позицию</button><button className="outline-button" onClick={collectFees} disabled={!connected || !hasPosition || !poolId || !isAdmin || Boolean(busy)}>Собрать комиссии</button></div>
              <div className="action-row"><button className="outline-button" onClick={closePosition} disabled={!connected || !hasPosition || !poolId || !isAdmin || Boolean(busy)}>Закрыть позицию</button><button className="outline-button" onClick={syncVault} disabled={!connected || !vault?.account?.inMarket || !poolId || !isAdmin || Boolean(busy)}>Sync vault</button></div>
              <small>Ticks должны быть кратны 60. TOKEN_0/TOKEN_1 — порядок mint внутри пула.</small>
            </div>
          </article>
        </div>
      </section>

      <section className="config-section">
        <div className="config-copy"><p className="eyebrow">NETWORK CONFIGURATION</p><h2>Параметры Devnet</h2><p>Mint-адреса и pool ID из создаваемого devnet-пула можно заполнить здесь. Параметры сохраняются в этом браузере.</p></div>
        <div className="config-note"><span className="network"><i /> SOLANA DEVNET</span><code>{PROGRAM_ID.toBase58()}</code><small>Адрес программы из задания Week 13; подтверждён как executable в Devnet.</small></div>
      </section>

      <footer><span>LIQUIDITY VAULT · MVP</span><span>Не является финансовым советом · только Devnet</span></footer>
    </main>
  );
}

createRoot(document.getElementById("root")).render(<App />);
