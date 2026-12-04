import { FunctionsHttpError } from '@supabase/supabase-js'
import { supabase } from '@/services/supabase'
import type { InvoicePreview, InvoiceStatus } from '@/types/invoice.types'
import type { InvoiceInput } from '@/validations/invoice.schema'

async function invoke<T>(body: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.functions.invoke<T>('hacienda-invoice', { body })
  if (error instanceof FunctionsHttpError) {
    const result = await error.context.json().catch(() => null) as { error?: string } | null
    throw new Error(result?.error ?? 'No se pudo completar la operación de facturación.')
  }
  if (error) throw new Error('No se pudo conectar con el servicio de facturación.')
  return data as T
}

export const invoicesService = {
  read: (orderId: number) => invoke<InvoiceStatus | null>({ action: 'read', orderId }),
  refresh: (orderId: number) => invoke<InvoiceStatus>({ action: 'refresh', orderId }),
  download: (orderId: number) =>
    invoke<{ invoiceBase64: string; responseXml: string | null }>({ action: 'download', orderId }),
  preview: (invoice: InvoiceInput) => invoke<InvoicePreview>({ action: 'preview', invoice }),
  issue: (invoice: InvoiceInput, environment: InvoicePreview['environment']) =>
    invoke<InvoiceStatus>({ action: 'issue', invoice, environment }),
}
