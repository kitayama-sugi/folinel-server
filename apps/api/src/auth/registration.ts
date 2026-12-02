import { db } from '../db/sqlite/runtime';
import { createSqliteRegistrationService } from './sqlite-registration';

export {
  type RegistrationFailure,
  registrationCodeLimiter,
  registrationConfirmLimiter,
} from './registration-workflow';
export const { requestRegistrationCode, verifyRegistration } =
  createSqliteRegistrationService(db);
