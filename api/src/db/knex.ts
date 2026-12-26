import knex, { Knex } from 'knex';
import { config } from '../config';

export function createKnexConfig(overrides: Partial<Knex.MySql2ConnectionConfig> = {}): Knex.Config {
  return {
    client: 'mysql2',
    connection: {
      host: config.db.host,
      port: config.db.port,
      user: config.db.user,
      password: config.db.password,
      database: config.db.database,
      timezone: 'Z',
      decimalNumbers: true,
      supportBigNumbers: true,
      charset: 'utf8mb4',
      // Without TLS, someone on the network path could swap this key and read the password. In production it
      // is accepted only when the operator states that the network is private and encrypted.
      allowPublicKeyRetrieval: !config.isProduction || config.db.privateNetwork,
      ...overrides,
    } as Knex.MySql2ConnectionConfig,
    pool: config.db.pool,
    acquireConnectionTimeout: 10000,
  };
}

export const db = knex(createKnexConfig());

export type Executor = Knex | Knex.Transaction;
