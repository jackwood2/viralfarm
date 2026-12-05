// The model gateway: every model call of the agent goes through it, is measured from the provider's reply and is
// charged to the run's creator (REQ-TECH-69 to 73). See ./README.md.
export { createGateway, type Gateway } from './server';
export { CREDIT_REFUSAL_MARKER, defaultCreditRefusal, isCreditRefusal } from './refusal';
export { readUsage, costUsdMicros, isPricedModel, priceReading, unpriceableRequest, WEB_SEARCH_USD_MICROS_EACH, type UsageReading, type CostResult } from './usage';
export type { Charger, CloseCall, MeasuredCall, ReportedUsage, SeenUsage, CreditRefusal, GatewayAlert, GatewayLogEntry, GatewayOptions, ProviderHealth } from './types';
