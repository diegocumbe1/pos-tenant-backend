import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AuthenticatedUser } from '../auth/types/tenant-context.interface';
import { PlatformActor } from './decorators/platform-actor.decorator';
import {
  CreatePlanPriceDto,
  CreateBundleDiscountDto,
  CreateTermDiscountDto,
  TermDiscountHistoryQueryDto,
  CreatePlatformExpenseDto,
  BackfillRecurringExpenseDto,
  CorrectPaymentDto,
  CreatePaymentDto,
  DeleteTenantDto,
  UpdatePaymentTraceDto,
  CreateRecurringExpenseDto,
  PlanPriceHistoryQueryDto,
  PlatformFinanceMonthQueryDto,
  PlatformFinanceQueryDto,
  SetFeatureOverrideDto,
  SetTenantStatusDto,
  SetUserPhoneDto,
  SetUserStatusDto,
  SubscriptionActionDto,
  UpdateBillingContactDto,
  UpdatePlatformExpenseDto,
  UpdatePlanDto,
  UpdatePlatformFinanceGoalDto,
  UpdatePricingConfigDto,
  UpdateRecurringExpenseDto,
  UpdateSubscriptionDto,
  UpsertBillingContactDto,
  UpsertPlatformFinanceGoalDto,
  SetAlexaPhraseDto,
  UpsertAlexaSkillDto,
  VoidPaymentDto,
} from './dto/platform.dto';
import { PlatformAdminGuard } from './guards/platform-admin.guard';
import { AlexaSkillsService } from '../integrations/alexa/alexa-skills.service';
import { PaymentCorrectionsService } from './payment-corrections';
import { PlatformService } from './platform.service';
import { PlanPricingService } from './pricing/plan-pricing.service';
import { TenantDeletionService } from './tenant-deletion.service';

/**
 * Backoffice de plataforma (super-admin, cross-tenant).
 * Guards: JwtAuthGuard → PlatformAdminGuard. NO usa TenantGuard ni X-Tenant-Id.
 * Toda mutación se audita (PlatformAuditLog). Ver docs/BACKOFFICE_ARCHITECTURE.md §3.
 */
@ApiTags('Platform')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PlatformAdminGuard)
@Controller('platform')
export class PlatformController {
  constructor(
    private readonly platform: PlatformService,
    private readonly alexaSkills: AlexaSkillsService,
    private readonly pricing: PlanPricingService,
    private readonly corrections: PaymentCorrectionsService,
    private readonly tenantDeletion: TenantDeletionService,
  ) {}

  // ─── Configuracion comercial global ──────────────────────────────────────────

  @Get('pricing-config')
  @ApiOperation({ summary: 'Get USD to COP pricing rate' })
  getPricingConfig() {
    return this.platform.getPricingConfig();
  }

  @Get('pricing-config/history')
  @ApiOperation({ summary: 'Rate change history (super admin only)' })
  getRateHistory() {
    return this.pricing.getRateHistory();
  }

  // ─── Precios de planes por vertical (con fecha efectiva) ─────────────────────

  @Get('plan-prices')
  @ApiOperation({
    summary: 'Current plan price matrix (vertical x plan x prepay term)',
  })
  getPlanPrices() {
    // Misma fuente que la landing: el super-admin ve exactamente el número que
    // ve el cliente, no una aproximación calculada aparte.
    return this.pricing.getTermPricingMatrixAt();
  }

  @Get('plan-prices/history')
  @ApiOperation({ summary: 'Plan price change history (super admin only)' })
  @ApiQuery({ name: 'verticalCode', required: false })
  @ApiQuery({ name: 'planCode', required: false })
  getPlanPriceHistory(@Query() query: PlanPriceHistoryQueryDto) {
    return this.pricing.getPlanPriceHistory(query);
  }

  @Post('plan-prices')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Set a plan price from a date (append-only, never overwrites)',
  })
  createPlanPrice(
    @Body() dto: CreatePlanPriceDto,
    @PlatformActor() actor: AuthenticatedUser,
  ) {
    return this.platform.createPlanPrice(dto, actor.id);
  }

  // ─── Descuentos por pago anticipado (3 / 6 / 12 meses) ───────────────────────

  @Get('term-discounts')
  @ApiOperation({
    summary: 'Current prepay discount policy (global + overrides)',
  })
  getTermDiscounts() {
    return this.pricing.getTermDiscountMatrixAt();
  }

  @Get('term-discounts/history')
  @ApiOperation({ summary: 'Prepay discount history (super admin only)' })
  @ApiQuery({ name: 'verticalCode', required: false })
  @ApiQuery({ name: 'planCode', required: false })
  @ApiQuery({ name: 'termMonths', required: false })
  getTermDiscountHistory(@Query() query: TermDiscountHistoryQueryDto) {
    return this.pricing.getTermDiscountHistory(query);
  }

  @Post('term-discounts')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary:
      'Set a prepay discount from a date (append-only, never overwrites)',
  })
  createTermDiscount(
    @Body() dto: CreateTermDiscountDto,
    @PlatformActor() actor: AuthenticatedUser,
  ) {
    return this.platform.createTermDiscount(dto, actor.id);
  }

  // ─── Combo de verticales (2 o 3) ─────────────────────────────────────────────

  @Get('bundle-discounts')
  @ApiOperation({
    summary:
      'Current bundle discount and the price of every combo (plan × term)',
  })
  getBundleDiscounts() {
    return this.pricing.getBundleMatrixAt();
  }

  @Get('bundle-discounts/history')
  @ApiOperation({ summary: 'Bundle discount history (super admin only)' })
  getBundleDiscountHistory() {
    return this.pricing.getBundleDiscountHistory();
  }

  @Post('bundle-discounts')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary:
      'Set the discount per additional vertical from a date (append-only)',
  })
  createBundleDiscount(
    @Body() dto: CreateBundleDiscountDto,
    @PlatformActor() actor: AuthenticatedUser,
  ) {
    return this.platform.createBundleDiscount(dto, actor.id);
  }

  @Patch('pricing-config')
  @ApiOperation({ summary: 'Update USD to COP pricing rate' })
  updatePricingConfig(
    @Body() dto: UpdatePricingConfigDto,
    @PlatformActor() actor: AuthenticatedUser,
  ) {
    return this.platform.updatePricingConfig(dto, actor.id);
  }

  @Delete('pricing-config')
  @ApiOperation({ summary: 'Reset USD to COP pricing rate to default' })
  resetPricingConfig(@PlatformActor() actor: AuthenticatedUser) {
    return this.platform.resetPricingConfig(actor.id);
  }

  // ─── Dashboard / overview ──────────────────────────────────────────────────────

  @Get('plan-features')
  @ApiOperation({ summary: 'Plan feature values (factory + backoffice edits)' })
  getPlanFeatures() {
    return this.platform.getPlanFeatures();
  }

  @Patch('plan-features/assistant-verticals/:vertical')
  @ApiOperation({
    summary: 'Turn Pregúntale a Lynko on/off for a whole vertical',
  })
  setAssistantVertical(
    @Param('vertical') vertical: string,
    @Body() body: { enabled?: boolean },
    @PlatformActor() actor: AuthenticatedUser,
  ) {
    return this.platform.setAssistantVertical(
      vertical,
      body?.enabled as boolean,
      actor.id,
    );
  }

  @Patch('plan-features/:plan')
  @ApiOperation({
    summary:
      'Edit feature values of one plan (null on a numeric limit = unlimited)',
  })
  updatePlanFeatures(
    @Param('plan') plan: string,
    @Body() body: { values?: Record<string, unknown> },
    @PlatformActor() actor: AuthenticatedUser,
  ) {
    return this.platform.updatePlanFeatures(plan, body?.values ?? {}, actor.id);
  }

  @Get('overview')
  @ApiOperation({
    summary: 'Platform dashboard stats (tenants, MRR, payments)',
  })
  getOverview() {
    return this.platform.getOverview();
  }

  @Get('payments')
  @ApiOperation({ summary: 'Global payment history (optional ?month=YYYY-MM)' })
  @ApiQuery({ name: 'month', required: false, example: '2026-06' })
  listAllPayments(@Query('month') month?: string) {
    return this.platform.listAllPayments(month);
  }

  // ─── Finanzas internas de plataforma ─────────────────────────────────────────

  @Get('finance/dashboard')
  @ApiOperation({
    summary: 'Platform finance dashboard (revenue, expenses, goals)',
  })
  getPlatformFinanceDashboard(@Query() query: PlatformFinanceQueryDto) {
    return this.platform.getPlatformFinanceDashboard(query);
  }

  @Get('finance/cashflow')
  @ApiOperation({
    summary:
      'Monthly cash flow: received, pending, expected, expenses, balances',
  })
  getPlatformCashflow(@Query('month') month?: string) {
    return this.platform.getPlatformCashflow(month);
  }

  @Get('finance/income')
  @ApiOperation({
    summary:
      'Income ledger: every payment by date (cash basis) + daily series + gross/discount/net totals',
  })
  listPlatformIncome(@Query() query: PlatformFinanceQueryDto) {
    return this.platform.listPlatformIncome(query);
  }

  @Get('finance/expenses')
  @ApiOperation({ summary: 'List platform internal expenses' })
  listPlatformExpenses(@Query() query: PlatformFinanceQueryDto) {
    return this.platform.listPlatformExpenses(query);
  }

  // ─── Gastos recurrentes (compromisos) ────────────────────────────────────────

  @Get('finance/recurring-expenses')
  @ApiOperation({
    summary: 'List recurring expense commitments (infra, domains, ads…)',
  })
  @ApiQuery({ name: 'includeInactive', required: false, example: false })
  listRecurringExpenses(@Query('includeInactive') includeInactive?: string) {
    return this.platform.listRecurringExpenses(includeInactive === 'true');
  }

  @Post('finance/recurring-expenses')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Create a recurring expense commitment' })
  createRecurringExpense(
    @Body() dto: CreateRecurringExpenseDto,
    @PlatformActor() actor: AuthenticatedUser,
  ) {
    return this.platform.createRecurringExpense(dto, actor.id);
  }

  @Patch('finance/recurring-expenses/:id')
  @ApiOperation({ summary: 'Update a recurring expense commitment' })
  updateRecurringExpense(
    @Param('id') id: string,
    @Body() dto: UpdateRecurringExpenseDto,
    @PlatformActor() actor: AuthenticatedUser,
  ) {
    return this.platform.updateRecurringExpense(id, dto, actor.id);
  }

  @Get('finance/recurring-expenses/:id/backfill')
  @ApiOperation({
    summary: 'Vista previa: ciclos del contrato que faltan por registrar',
  })
  previewRecurringBackfill(@Param('id') id: string) {
    return this.platform.previewRecurringBackfill(id);
  }

  @Post('finance/recurring-expenses/:id/backfill')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Poner al día: crea los ciclos que faltan desde el inicio',
  })
  applyRecurringBackfill(
    @Param('id') id: string,
    @Body() dto: BackfillRecurringExpenseDto,
    @PlatformActor() actor: AuthenticatedUser,
  ) {
    return this.platform.applyRecurringBackfill(
      id,
      actor.id,
      dto.pastCyclesStatus ?? 'paid',
    );
  }

  @Get('finance/recurring-expenses/:id/charges')
  @ApiOperation({ summary: 'Cobros (ciclos) de un contrato recurrente' })
  listRecurringCharges(@Param('id') id: string) {
    return this.platform.listRecurringCharges(id);
  }

  @Delete('finance/recurring-expenses/:id')
  @ApiOperation({
    summary: 'Cancel a commitment (keeps the charges already paid)',
  })
  deleteRecurringExpense(
    @Param('id') id: string,
    @PlatformActor() actor: AuthenticatedUser,
  ) {
    return this.platform.deleteRecurringExpense(id, actor.id);
  }

  @Post('finance/recurring-expenses/run')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Materialize all due recurring charges as expenses',
  })
  runRecurringExpenses() {
    return this.platform.generateDueRecurringExpenses();
  }

  @Post('finance/expenses')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Create a platform internal expense' })
  createPlatformExpense(
    @Body() dto: CreatePlatformExpenseDto,
    @PlatformActor() actor: AuthenticatedUser,
  ) {
    return this.platform.createPlatformExpense(dto, actor.id);
  }

  @Patch('finance/expenses/:id')
  @ApiOperation({ summary: 'Update a platform internal expense' })
  updatePlatformExpense(
    @Param('id') id: string,
    @Body() dto: UpdatePlatformExpenseDto,
    @PlatformActor() actor: AuthenticatedUser,
  ) {
    return this.platform.updatePlatformExpense(id, dto, actor.id);
  }

  @Delete('finance/expenses/:id')
  @ApiOperation({ summary: 'Delete a platform internal expense' })
  deletePlatformExpense(
    @Param('id') id: string,
    @PlatformActor() actor: AuthenticatedUser,
  ) {
    return this.platform.deletePlatformExpense(id, actor.id);
  }

  @Get('finance/goals')
  @ApiOperation({ summary: 'List platform finance goals for a month' })
  listPlatformFinanceGoals(@Query() query: PlatformFinanceMonthQueryDto) {
    return this.platform.listPlatformFinanceGoals(query.month);
  }

  @Post('finance/goals')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Create or update a platform finance goal' })
  upsertPlatformFinanceGoal(
    @Body() dto: UpsertPlatformFinanceGoalDto,
    @PlatformActor() actor: AuthenticatedUser,
  ) {
    return this.platform.upsertPlatformFinanceGoal(dto, actor.id);
  }

  @Patch('finance/goals/:id')
  @ApiOperation({ summary: 'Update a platform finance goal' })
  updatePlatformFinanceGoal(
    @Param('id') id: string,
    @Body() dto: UpdatePlatformFinanceGoalDto,
    @PlatformActor() actor: AuthenticatedUser,
  ) {
    return this.platform.updatePlatformFinanceGoal(id, dto, actor.id);
  }

  @Delete('finance/goals/:id')
  @ApiOperation({ summary: 'Delete a platform finance goal' })
  deletePlatformFinanceGoal(
    @Param('id') id: string,
    @PlatformActor() actor: AuthenticatedUser,
  ) {
    return this.platform.deletePlatformFinanceGoal(id, actor.id);
  }

  // ─── Tenants + features ───────────────────────────────────────────────────────

  @Get('tenants')
  @ApiOperation({
    summary: 'List all tenants (status + subscription + counts)',
  })
  listTenants() {
    return this.platform.listTenants();
  }

  @Get('tenants/:id')
  @ApiOperation({ summary: 'Tenant detail + effective features' })
  getTenant(@Param('id') id: string) {
    return this.platform.getTenant(id);
  }

  @Patch('tenants/:id/plan')
  @ApiOperation({ summary: 'Change tenant plan' })
  updatePlan(
    @Param('id') id: string,
    @Body() dto: UpdatePlanDto,
    @PlatformActor() actor: AuthenticatedUser,
  ) {
    return this.platform.updatePlan(id, dto, actor.id);
  }

  @Patch('tenants/:id/features')
  @ApiOperation({ summary: 'Set a feature override (value=null removes it)' })
  setFeatureOverride(
    @Param('id') id: string,
    @Body() dto: SetFeatureOverrideDto,
    @PlatformActor() actor: AuthenticatedUser,
  ) {
    return this.platform.setFeatureOverride(id, dto, actor.id);
  }

  @Delete('tenants/:id/features')
  @ApiOperation({ summary: 'Clear all feature overrides' })
  clearOverrides(
    @Param('id') id: string,
    @PlatformActor() actor: AuthenticatedUser,
  ) {
    return this.platform.clearOverrides(id, actor.id);
  }

  @Get('tenants/:id/usage')
  @ApiOperation({ summary: 'Tenant usage vs plan limits' })
  getUsage(@Param('id') id: string) {
    return this.platform.getUsage(id);
  }

  @Get('tenants/:id/audit')
  @ApiOperation({ summary: 'Read administrative changes for one tenant' })
  getTenantAudit(@Param('id') id: string, @Query('cursor') cursor?: string) {
    return this.platform.getTenantAudit(id, cursor);
  }

  @Get('tenants/:id/operations')
  @ApiOperation({
    summary: 'Read-only operational cockpit for a tenant',
    description:
      'Super-admin observability: branches, users, products, inventory, tables and recent orders without tenant impersonation.',
  })
  getTenantOperations(@Param('id') id: string) {
    return this.platform.getTenantOperations(id);
  }

  // ─── Estado de cuenta ───────────────────────────────────────────────────────

  @Patch('tenants/:id/status')
  @ApiOperation({ summary: 'Set tenant operational status' })
  setTenantStatus(
    @Param('id') id: string,
    @Body() dto: SetTenantStatusDto,
    @PlatformActor() actor: AuthenticatedUser,
  ) {
    return this.platform.setTenantStatus(id, dto, actor.id);
  }

  // ─── Borrado definitivo ──────────────────────────────────────────────────────

  @Get('tenants/:id/deletion-preview')
  @ApiOperation({
    summary: 'What deleting this tenant would remove, and what blocks it',
  })
  getDeletionPreview(@Param('id') id: string) {
    return this.tenantDeletion.preview(id);
  }

  @Post('tenants/:id/delete')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Permanently delete a tenant and all its data (cascade)',
    description:
      'Requires the tenant to be suspended/cancelled, the slug typed back and a reason. Runs in one transaction.',
  })
  deleteTenant(
    @Param('id') id: string,
    @Body() dto: DeleteTenantDto,
    @PlatformActor() actor: AuthenticatedUser,
  ) {
    return this.tenantDeletion.delete(id, dto, actor.id);
  }

  // ─── Usuarios del tenant ──────────────────────────────────────────────────────

  @Get('tenants/:id/users')
  @ApiOperation({ summary: 'List users of a tenant' })
  listTenantUsers(@Param('id') id: string) {
    return this.platform.listTenantUsers(id);
  }

  @Patch('users/:id/phone')
  @ApiOperation({
    summary: 'Set the phone this user writes from on WhatsApp (agent identity)',
  })
  setUserPhone(
    @Param('id') id: string,
    @Body() dto: SetUserPhoneDto,
    @PlatformActor() actor: AuthenticatedUser,
  ) {
    return this.platform.setUserPhone(id, dto.phone ?? null, actor.id);
  }

  @Patch('users/:id/status')
  @ApiOperation({ summary: 'Enable/disable a user (ACTIVE | DISABLED)' })
  setUserStatus(
    @Param('id') id: string,
    @Body() dto: SetUserStatusDto,
    @PlatformActor() actor: AuthenticatedUser,
  ) {
    return this.platform.setUserStatus(id, dto.status, actor.id);
  }

  // ─── Suscripción ──────────────────────────────────────────────────────────────

  @Get('tenants/:id/subscription')
  @ApiOperation({ summary: 'Get tenant subscription' })
  getSubscription(@Param('id') id: string) {
    return this.platform.getSubscription(id);
  }

  @Patch('tenants/:id/subscription')
  @ApiOperation({ summary: 'Update subscription commercial fields' })
  updateSubscription(
    @Param('id') id: string,
    @Body() dto: UpdateSubscriptionDto,
    @PlatformActor() actor: AuthenticatedUser,
  ) {
    return this.platform.updateSubscription(id, dto, actor.id);
  }

  @Post('tenants/:id/subscription/activate')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Activate subscription (→ tenant ACTIVE)' })
  activateSubscription(
    @Param('id') id: string,
    @Body() dto: SubscriptionActionDto,
    @PlatformActor() actor: AuthenticatedUser,
  ) {
    return this.platform.setSubscriptionStatus(
      id,
      'activate',
      actor.id,
      dto.reason,
    );
  }

  @Post('tenants/:id/subscription/suspend')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Suspend subscription (→ tenant SUSPENDED)' })
  suspendSubscription(
    @Param('id') id: string,
    @Body() dto: SubscriptionActionDto,
    @PlatformActor() actor: AuthenticatedUser,
  ) {
    return this.platform.setSubscriptionStatus(
      id,
      'suspend',
      actor.id,
      dto.reason,
    );
  }

  @Post('tenants/:id/subscription/cancel')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Cancel subscription (→ tenant INACTIVE)' })
  cancelSubscription(
    @Param('id') id: string,
    @Body() dto: SubscriptionActionDto,
    @PlatformActor() actor: AuthenticatedUser,
  ) {
    return this.platform.setSubscriptionStatus(
      id,
      'cancel',
      actor.id,
      dto.reason,
    );
  }

  // ─── Pagos / facturación ────────────────────────────────────────────────────────

  @Get('tenants/:id/payments')
  @ApiOperation({ summary: 'Payment history of a tenant' })
  async listPayments(@Param('id') id: string) {
    const [{ payments }, charges] = await Promise.all([
      this.platform.listPayments(id),
      this.corrections.chargesByPayment(id),
    ]);
    return {
      payments: payments.map((p) => ({ ...p, charge: charges.get(p.id) })),
    };
  }

  @Post('tenants/:id/payments')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Register a payment (manual). extendPeriod=true → advance payment',
  })
  createPayment(
    @Param('id') id: string,
    @Body() dto: CreatePaymentDto,
    @PlatformActor() actor: AuthenticatedUser,
  ) {
    return this.platform.createPayment(id, dto, actor.id);
  }

  @Post('tenants/:id/payments/:paymentId/receipt-link')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Enlace público del comprobante de un pago (lo genera si falta)',
  })
  ensureReceiptLink(
    @Param('id') id: string,
    @Param('paymentId') paymentId: string,
  ) {
    return this.platform.ensureReceiptToken(id, paymentId);
  }

  @Patch('tenants/:id/payments/:paymentId/trace')
  @ApiOperation({
    summary:
      'Trazabilidad interna de un pago: canal, cuenta, comisión, fecha esperada y real de abono',
  })
  updatePaymentTrace(
    @Param('id') id: string,
    @Param('paymentId') paymentId: string,
    @Body() dto: UpdatePaymentTraceDto,
    @PlatformActor() actor: AuthenticatedUser,
  ) {
    return this.platform.updatePaymentTrace(id, paymentId, dto, actor.id);
  }

  @Patch('tenants/:id/payments/:paymentId')
  @ApiOperation({
    summary: 'Corrige un pago ya registrado (fechas, monto, método…)',
  })
  correctPayment(
    @Param('id') id: string,
    @Param('paymentId') paymentId: string,
    @Body() dto: CorrectPaymentDto,
    @PlatformActor() actor: AuthenticatedUser,
  ) {
    return this.corrections.correct(id, paymentId, dto, actor.id);
  }

  @Post('tenants/:id/payments/:paymentId/void')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Anula un pago mal registrado: deja de sumar y devuelve la vigencia. Queda en auditoría',
  })
  voidPayment(
    @Param('id') id: string,
    @Param('paymentId') paymentId: string,
    @Body() dto: VoidPaymentDto,
    @PlatformActor() actor: AuthenticatedUser,
  ) {
    return this.corrections.void(id, paymentId, dto, actor.id);
  }

  // ─── Contactos de cobro ─────────────────────────────────────────────────────────

  @Get('tenants/:id/billing-contacts')
  @ApiOperation({ summary: 'List billing contacts of a tenant' })
  listBillingContacts(@Param('id') id: string) {
    return this.platform.listBillingContacts(id);
  }

  @Post('tenants/:id/billing-contacts')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Create a billing contact' })
  createBillingContact(
    @Param('id') id: string,
    @Body() dto: UpsertBillingContactDto,
    @PlatformActor() actor: AuthenticatedUser,
  ) {
    return this.platform.createBillingContact(id, dto, actor.id);
  }

  @Patch('tenants/:id/billing-contacts/:contactId')
  @ApiOperation({ summary: 'Update a billing contact' })
  updateBillingContact(
    @Param('id') id: string,
    @Param('contactId') contactId: string,
    @Body() dto: UpdateBillingContactDto,
    @PlatformActor() actor: AuthenticatedUser,
  ) {
    return this.platform.updateBillingContact(id, contactId, dto, actor.id);
  }

  @Delete('tenants/:id/billing-contacts/:contactId')
  @ApiOperation({ summary: 'Delete a billing contact' })
  deleteBillingContact(
    @Param('id') id: string,
    @Param('contactId') contactId: string,
    @PlatformActor() actor: AuthenticatedUser,
  ) {
    return this.platform.deleteBillingContact(id, contactId, actor.id);
  }

  // ─── Skills de Alexa ──────────────────────────────────────────────────────
  // Solo plataforma por ahora. El equivalente bajo `/tenant/alexa`, para que
  // cada negocio administre la suya, queda pendiente: el servicio ya sirve
  // igual, cambia el guard y de dónde sale el tenantId.
  // Ver docs/ALEXA_SELF_SERVICE_PLAN.md §5.

  @Get('alexa/skills')
  @ApiOperation({ summary: 'List registered Alexa skills' })
  listAlexaSkills() {
    return this.alexaSkills.list();
  }

  @Post('alexa/skills')
  @ApiOperation({
    summary: 'Register or update an Alexa skill (upsert by applicationId)',
  })
  upsertAlexaSkill(@Body() dto: UpsertAlexaSkillDto) {
    return this.alexaSkills.upsert(dto);
  }

  @Put('alexa/skills/:id/phrase')
  @ApiOperation({ summary: 'Set or rotate the activation phrase' })
  setAlexaPhrase(@Param('id') id: string, @Body() dto: SetAlexaPhraseDto) {
    return this.alexaSkills.setPhrase(id, dto.phrase);
  }

  @Post('alexa/skills/:id/revoke')
  @ApiOperation({ summary: 'End the current voice session' })
  revokeAlexaSkill(@Param('id') id: string) {
    return this.alexaSkills.revoke(id);
  }

  @Delete('alexa/skills/:id/account')
  @ApiOperation({ summary: 'Unpin the Amazon account from the skill' })
  unlinkAlexaAccount(@Param('id') id: string) {
    return this.alexaSkills.unlinkAccount(id);
  }

  @Delete('alexa/skills/:id')
  @ApiOperation({ summary: 'Delete an Alexa skill registration' })
  deleteAlexaSkill(@Param('id') id: string) {
    return this.alexaSkills.remove(id);
  }
}
