import { readFileSync } from 'node:fs';
import { Connection, Keypair, PublicKey } from '@solana/web3.js';
import { LAMPORTS_PER_SOL } from '../constants.js';

/**
 * The bot's wallet. In the baseline it is used for identity + balance reads only;
 * signing is reserved for the live executor (Phase 3).
 *
 * SECURITY: use a dedicated hot wallet holding only what you are willing to lose.
 * Never point this at your main wallet.
 */
export class Wallet {
  private constructor(
    private connection: Connection,
    readonly publicKey: PublicKey | null,
    private readonly keypair: Keypair | null,
  ) {}

  static async load(connection: Connection, opts: { keypairPath?: string; publicKey?: string }): Promise<Wallet> {
    if (opts.keypairPath) {
      const secret = Uint8Array.from(JSON.parse(readFileSync(opts.keypairPath, 'utf8')) as number[]);
      const kp = await Keypair.fromSecretKey(secret);
      return new Wallet(connection, kp.publicKey, kp);
    }
    return new Wallet(connection, opts.publicKey ? new PublicKey(opts.publicKey) : null, null);
  }

  get canSign(): boolean {
    return this.keypair !== null;
  }

  /** Internal: only the live executor should call this. */
  signer(): Keypair {
    if (!this.keypair) throw new Error('wallet has no keypair loaded');
    return this.keypair;
  }

  async solBalance(): Promise<number | null> {
    if (!this.publicKey) return null;
    return Number(await this.connection.getBalance(this.publicKey, 'confirmed')) / LAMPORTS_PER_SOL;
  }
}
