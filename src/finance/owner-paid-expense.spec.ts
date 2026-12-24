import { planOwnerPaid, type LinkedFunding } from './owner-paid-expense';

const own: LinkedFunding = {
  movementId: 'm1',
  allocationId: 'a1',
  allocatedCOP: 21000,
  isOwn: true,
};
const manual: LinkedFunding = {
  movementId: 'm2',
  allocationId: 'a2',
  allocatedCOP: 15000,
  isOwn: false,
};

describe('planOwnerPaid', () => {
  it('editar a "lo pagó el dueño" crea su aporte', () => {
    expect(
      planOwnerPaid({
        wasOutside: false,
        isOutside: true,
        amountCOP: 21000,
        linked: [],
      }),
    ).toEqual({ action: 'CREATE', amountCOP: 21000 });
  });

  it('cambiar el valor cambia el aporte, no crea otro', () => {
    expect(
      planOwnerPaid({
        wasOutside: true,
        isOutside: true,
        amountCOP: 30000,
        linked: [own],
      }),
    ).toEqual({ action: 'UPDATE', funding: own, amountCOP: 30000 });
  });

  it('volver a una cuenta del negocio quita el aporte', () => {
    expect(
      planOwnerPaid({
        wasOutside: true,
        isOutside: false,
        amountCOP: 21000,
        linked: [own],
      }),
    ).toEqual({ action: 'REMOVE', funding: own });
  });

  it('no toca un aporte vinculado a mano a un gasto de la caja', () => {
    expect(
      planOwnerPaid({
        wasOutside: false,
        isOutside: false,
        amountCOP: 21000,
        linked: [own, manual],
      }),
    ).toEqual({ action: 'NONE' });
  });

  it('solo aporta lo que otros aportes no explican', () => {
    expect(
      planOwnerPaid({
        wasOutside: false,
        isOutside: true,
        amountCOP: 21000,
        linked: [manual],
      }),
    ).toEqual({ action: 'CREATE', amountCOP: 6000 });
  });
});
