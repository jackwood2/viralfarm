// lib/db: the one way a back-end process gets a database pool (README.md here).
export {
  servicePool, ServiceRoleClient, SERVICE_ROLE, readDbLimits, databaseTls, DB_LIMIT_DEFAULTS, type ServicePoolOptions, type DbLimits, type Env,
  guardPool, waitForDatabase, logConnectionError, noteConnectionFailure, takeConnectionFailures, type WaitForDatabaseOptions,
} from './service-pool';
