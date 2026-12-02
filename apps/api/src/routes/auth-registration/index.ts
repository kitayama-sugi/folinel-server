import {
  requestRegistrationCode,
  verifyRegistration,
} from '../../auth/registration';
import { createRegistrationRoutes } from './routes';

// 当前生产入口统一使用 SQLite 注册服务。
export const registrationRoutes = createRegistrationRoutes({
  requestRegistrationCode,
  verifyRegistration,
});
