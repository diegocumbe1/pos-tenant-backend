import { ConflictException } from '@nestjs/common';
import { dayStartCO } from '../common/date.util';
import { PaymentProofsService } from './payment-proofs.service';

/* eslint-disable @typescript-eslint/no-explicit-any */

const PROOF = {
  id: 'p1',
  tenantId: 't1',
  phone: '573001112233',
  chatId: '573001112233@c.us',
  waMessageId: 'wa1',
  mimeType: 'image/jpeg',
  storagePath: 'platform/payment-proofs/t1/wa1.jpg',
  caption: null,
  receivedAt: new Date('2026-12-08T15:00:00Z'),
  status: 'pending',
  paymentId: null,
  resolvedBy: null,
  resolvedAt: null,
  createdAt: new Date('2026-12-08T15:00:00Z'),
};

function build(over: { claim?: number; createPayment?: jest.Mock } = {}) {
  const prisma: any = {
    platformPaymentProof: {
      findUnique: jest.fn().mockResolvedValue(PROOF),
      updateMany: jest.fn().mockResolvedValue({ count: over.claim ?? 1 }),
      update: jest.fn().mockResolvedValue(PROOF),
    },
    tenant: {
      findUnique: jest.fn().mockResolvedValue({
        name: 'Barbería',
        plan: 'PRO',
        vertical: { code: 'barber' },
        billingGroup: null,
        subscription: {
          status: 'ACTIVE',
          billingCycle: 'monthly',
          trialEndsAt: null,
          nextPaymentDueAt: dayStartCO('2026-12-10'),
          currentPeriodEnd: dayStartCO('2026-12-10'),
          graceEndsAt: null,
          agreedPriceLockedAt: null,
          agreedPriceCOP: null,
          priceCOP: 92000,
        },
      }),
    },
    subscriptionPayment: { findFirst: jest.fn().mockResolvedValue(null) },
  };
  const supabase: any = {
    createPrivateSignedUrl: jest.fn().mockResolvedValue('https://signed'),
  };
  const platform: any = {
    createPayment: over.createPayment ?? jest.fn().mockResolvedValue({ id: 'pay1' }),
  };
  const pricing: any = { quoteCharge: jest.fn().mockResolvedValue({ amount: 92000 }) };
  const sender: any = {
    send: jest.fn().mockResolvedValue({ results: [{ channel: 'whatsapp', status: 'sent' }] }),
  };
  const service = new PaymentProofsService(
    prisma,
    supabase,
    {} as any,
    platform,
    pricing,
    sender,
  );
  return { service, prisma, platform, sender };
}

describe('PaymentProofsService', () => {
  // El periodo sugerido depende de HOY: sin fijarlo, la prueba vence sola.
  beforeAll(() => {
    jest.useFakeTimers({ now: PROOF.receivedAt, advanceTimers: true });
  });
  afterAll(() => {
    jest.useRealTimers();
  });

  it('ignora mensajes que no son de la sesión de plataforma', async () => {
    const { service, prisma } = build();
    await service.onMessage({
      tenantId: 'otro',
      branchId: 'b',
      chatId: 'x',
      phone: '57300',
      body: '',
      fromMe: false,
      type: 'image',
      hasMedia: true,
      messageId: 'm',
      downloadMedia: jest.fn(),
    });
    expect(prisma.platformPaymentProof.findUnique).not.toHaveBeenCalled();
  });

  it('confirma: registra el pago sugerido y envía la confirmación', async () => {
    const { service, platform, sender } = build();
    const result = await service.confirm('p1', {}, 'admin');
    expect(platform.createPayment).toHaveBeenCalledWith(
      't1',
      expect.objectContaining({
        amount: 92000,
        periodStart: '2026-12-10',
        periodEnd: '2027-01-10',
        extendPeriod: true,
      }),
      'admin',
    );
    expect(sender.send).toHaveBeenCalledWith(
      't1',
      { templateKey: 'payment_received', channels: ['whatsapp'] },
      'admin',
    );
    expect(result).toEqual({ paymentId: 'pay1', receipt: { status: 'sent', error: undefined } });
  });

  it('dos toques no crean dos pagos', async () => {
    const { service, platform } = build({ claim: 0 });
    await expect(service.confirm('p1', {}, 'admin')).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(platform.createPayment).not.toHaveBeenCalled();
  });

  it('si el pago falla, el comprobante vuelve a quedar pendiente', async () => {
    const { service, prisma } = build({
      createPayment: jest.fn().mockRejectedValue(new Error('boom')),
    });
    await expect(service.confirm('p1', {}, 'admin')).rejects.toThrow('boom');
    expect(prisma.platformPaymentProof.update).toHaveBeenCalledWith({
      where: { id: 'p1' },
      data: { status: 'pending', resolvedBy: null, resolvedAt: null },
    });
  });
});
