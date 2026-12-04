import { z } from 'zod'

const identificationPatterns = {
  '01': /^\d{9}$/,
  '02': /^[A-Z0-9]{10}$/,
  '03': /^\d{11,12}$/,
  '04': /^\d{10}$/,
}

export const paymentMethods = {
  '01': 'Efectivo',
  '02': 'Tarjeta',
  '03': 'Cheque',
  '04': 'Transferencia',
  '05': 'Recaudado por terceros',
  '06': 'SINPE Móvil',
  '07': 'Plataforma digital',
  '99': 'Otro',
} as const

export const taxRates = {
  '01': 0, '02': 1, '03': 2, '04': 4, '08': 13, '09': 0.5, '10': 0, '11': 0,
} as const

export const fiscalIdSchema = z.object({
  tipo: z.enum(['01', '02', '03', '04']),
  numero: z.string().trim().toUpperCase(),
}).refine(({ tipo, numero }) => identificationPatterns[tipo].test(numero), {
  message: 'La identificación no corresponde al tipo seleccionado.',
})

export const invoiceSchema = z.object({
  orderId: z.number().int().positive().max(9_999_999_999),
  receiver: z.object({
    nombre: z.string().trim().min(3).max(100),
    identificacion: fiscalIdSchema,
    correoElectronico: z.string().trim().email().max(160),
  }),
  receiverActivity: z.string().trim().regex(/^\d{6}$/).or(z.literal('')),
  receiverClaimsTaxCredit: z.boolean().default(false),
  payment: z.enum(['01', '02', '03', '04', '05', '06', '07', '99']),
  otherPayment: z.string().trim().max(100),
  pricesIncludeTax: z.boolean(),
  lines: z.array(z.object({
    id: z.number().int().positive(),
    cabys: z.string().trim().regex(/^\d{13}$/),
    unit: z.string().trim().regex(/^[\p{L}\d%²³°/.-]{1,20}$/u),
    tax: z.enum(['01', '02', '03', '04', '08', '09', '10', '11']),
    service: z.boolean(),
  })).min(1).max(1000),
}).refine((value) => value.payment !== '99' || value.otherPayment.length >= 3, {
  message: 'Describe el otro medio de pago.',
}).refine((value) => !value.receiverClaimsTaxCredit || value.receiverActivity.length === 6, {
  path: ['receiverActivity'],
  message: 'Indica la actividad económica del receptor para crédito fiscal o gasto deducible.',
})

export type InvoiceInput = z.infer<typeof invoiceSchema>
