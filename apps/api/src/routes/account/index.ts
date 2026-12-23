import { Elysia } from 'elysia';
import { libraryRoutes } from '../library';
import { accountMembershipRoutes } from '../memberships';
import { accountRedemptionRoutes } from '../redemption-codes';
import { emailChangeRoutes } from './email-change';
import { passwordRoutes } from './password';

export const accountRoutes = new Elysia({ prefix: '/api/v1/account' })
  .use(libraryRoutes)
  .use(passwordRoutes)
  .use(accountMembershipRoutes)
  .use(accountRedemptionRoutes)
  .use(emailChangeRoutes);
