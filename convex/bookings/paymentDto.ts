// Shared payment DTO projection compatibility entrypoint: resolves gateway
// proof-file references without ever exposing raw storage IDs, and decorates
// the recorder name. Implementation lives in service/paymentDto.ts; queries
// and payments forward through this module.
export type {
  PaymentDto,
  PaymentProofFileDto,
  ResolvedFileRef,
} from "./service/paymentDto";
export {
  buildPaymentDto,
  resolveProofFiles,
} from "./service/paymentDto";
