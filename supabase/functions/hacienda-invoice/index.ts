import { createClient } from 'npm:@supabase/supabase-js@2.119.2'
import {
  buildClave, buildFacturaXml, calculateInvoiceSummary, calculateLineItemTotals,
  DocumentType, Environment, getEnvironmentConfig, getStatus, HttpClient,
  loadCredentials, round5, signXml, Situation, submitDocument, TokenManager,
  validateDocumentXml, validateFacturaInput,
} from 'npm:@dojocoding/hacienda-sdk@0.12.1'
import { FacturaElectronicaSchema } from 'npm:@dojocoding/hacienda-shared@0.12.1'
import { Buffer } from 'node:buffer'
import { z } from 'zod'
import { fiscalIdSchema, invoiceSchema, taxRates, type InvoiceInput } from '../_shared/invoice.schema.ts'

const headers = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, x-client-info, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Cache-Control': 'no-store',
}
const projection = 'clave,consecutivo,ambiente,estado,total'
const orderId = invoiceSchema.shape.orderId
const environment = z.enum(['sandbox', 'production'])
const requestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('read'), orderId }),
  z.object({ action: z.literal('refresh'), orderId }),
  z.object({ action: z.literal('download'), orderId }),
  z.object({ action: z.literal('preview'), invoice: invoiceSchema }),
  z.object({ action: z.literal('issue'), invoice: invoiceSchema, environment }),
])
const configSchema = z.object({
  environment,
  branch: z.string().regex(/^\d{3}$/),
  terminal: z.string().regex(/^\d{5}$/),
  sequenceOffset: z.number().int().nonnegative().max(9_999_999_999),
  supplier: z.string().regex(/^[A-Z0-9]{9,12}$/),
  activity: z.string().regex(/^\d{6}$/),
  issuer: z.object({
    nombre: z.string().trim().min(3).max(100),
    identificacion: fiscalIdSchema,
    correoElectronico: z.string().email().max(160),
    ubicacion: z.object({
      provincia: z.string().regex(/^[1-7]$/),
      canton: z.string().regex(/^\d{2}$/),
      distrito: z.string().regex(/^\d{2}$/),
      otrasSenas: z.string().trim().min(5).max(250),
    }),
  }),
})
type Settings = z.infer<typeof configSchema>
type SubmissionRequest = Parameters<typeof submitDocument>[1]
type OrderLine = {
  id: number
  cantidad: number
  precio_unitario: number
  productos: { nombre: string } | null
}

class InvoiceError extends Error {
  constructor(message: string, readonly status = 422) { super(message) }
}

function env(key: string) {
  const value = Deno.env.get(key)
  if (!value) throw new InvoiceError('Falta configurar el servicio de facturación.', 503)
  return value
}

function getConfig() {
  const parsed = configSchema.safeParse(JSON.parse(env('HACIENDA_BILLING_CONFIG')))
  if (!parsed.success) throw new InvoiceError('Revisa la configuración fiscal del emisor.', 503)
  return parsed.data
}

async function authenticate(settings: Settings) {
  const envConfig = getEnvironmentConfig(
    settings.environment === 'sandbox' ? Environment.Sandbox : Environment.Production,
  )
  const tokenManager = new TokenManager({ envConfig })
  await tokenManager.authenticate(loadCredentials({
    username: env('HACIENDA_USERNAME'), password: env('HACIENDA_PASSWORD'),
  }))
  return new HttpClient({ envConfig, tokenManager })
}

function documentNumber(settings: Settings, date: Date, sequence: number) {
  if (!Number.isSafeInteger(sequence) || sequence < 1 || sequence > 9_999_999_999) {
    throw new InvoiceError('No se pudo obtener el consecutivo de facturación.', 503)
  }
  return {
    clave: buildClave({
      date, taxpayerId: settings.issuer.identificacion.numero, branch: settings.branch,
      pos: settings.terminal, documentType: DocumentType.FACTURA_ELECTRONICA,
      sequence, situation: Situation.NORMAL,
    }),
    numeroConsecutivo: settings.branch + settings.terminal + '01' + String(sequence).padStart(10, '0'),
  }
}

function createDocument(
  settings: Settings, input: InvoiceInput, rows: OrderLine[], total: number,
) {
  const fiscalLines = new Map(input.lines.map((line) => [line.id, line]))
  if (rows.length !== input.lines.length || rows.length !== fiscalLines.size) {
    throw new InvoiceError('Completa los datos fiscales de todos los artículos.')
  }
  const items = rows.map((row, index) => {
    const line = fiscalLines.get(row.id)
    const detail = row.productos?.nombre.trim()
    if (!line || !detail || detail.length < 3 || detail.length > 200) {
      throw new InvoiceError('Revisa los datos fiscales y la descripción de cada artículo.')
    }
    const rate = taxRates[line.tax]
    const price = Number(row.precio_unitario)
    return calculateLineItemTotals({
      numeroLinea: index + 1, codigoCabys: line.cabys, cantidad: row.cantidad,
      unidadMedida: line.unit, detalle: detail, esServicio: line.service,
      precioUnitario: input.pricesIncludeTax ? round5(price / (1 + rate / 100)) : price,
      impuesto: [{ codigo: '01', codigoTarifaIVA: line.tax, tarifa: rate }],
    })
  })
  const summary = calculateInvoiceSummary(items)
  if (summary.totalComprobante <= 0 || Math.round(summary.totalComprobante * 100) !== Math.round(total * 100)) {
    throw new InvoiceError('El total fiscal no coincide con el pedido pagado. Revisa los impuestos y precios.')
  }
  const date = new Date()
  return {
    ...documentNumber(settings, date, 1),
    fechaEmision: date.toISOString(),
    proveedorSistemas: settings.supplier, codigoActividadEmisor: settings.activity,
    codigoActividadReceptor: input.receiverActivity || undefined,
    emisor: settings.issuer, receptor: input.receiver, condicionVenta: '01',
    detalleServicio: items,
    resumenFactura: {
      ...summary,
      medioPago: [{
        tipoMedioPago: input.payment,
        ...(input.payment === '99' ? { medioPagoOtros: input.otherPayment } : {}),
        totalMedioPago: summary.totalComprobante,
      }],
    },
  }
}

function json(value: unknown, status = 200) { return Response.json(value, { status, headers }) }
function identification(value: InvoiceInput['receiver']['identificacion']) {
  return { tipoIdentificacion: value.tipo, numeroIdentificacion: value.numero }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers })
  if (req.method !== 'POST') return json({ error: 'Método no permitido.' }, 405)
  try {
    const token = req.headers.get('Authorization')?.match(/^Bearer (\S+)$/i)?.[1]
    if (!token) return json({ error: 'Inicia sesión para continuar.' }, 401)
    const db = createClient(env('SUPABASE_URL'), env('SUPABASE_SERVICE_ROLE_KEY'), {
      auth: { persistSession: false, autoRefreshToken: false },
    })
    const { data: { user }, error: authError } = await db.auth.getUser(token)
    if (authError || !user) return json({ error: 'Inicia sesión para continuar.' }, 401)
    const { data: profile, error: profileError } = await db.from('perfiles')
      .select('rol').eq('id', user.id).single()
    if (profileError || profile?.rol !== 'administrador') {
      return json({ error: 'Solo los administradores pueden facturar.' }, 403)
    }
    const raw = await req.text()
    if (raw.length > 200_000) return json({ error: 'La solicitud es demasiado grande.' }, 413)
    const request = requestSchema.safeParse(JSON.parse(raw))
    if (!request.success) return json({ error: 'Revisa los campos fiscales obligatorios.' }, 422)
    const data = request.data
    const id = 'orderId' in data ? data.orderId : data.invoice.orderId
    const invoices = db.from('facturas_electronicas')
    const { data: existing, error: readError } = await invoices.select(projection).eq('pedido_id', id).maybeSingle()
    if (readError) throw readError
    if (data.action === 'read') return json(existing)
    if (data.action === 'download') {
      if (existing?.estado !== 'aceptado') {
        throw new InvoiceError('Los XML se pueden descargar cuando Hacienda acepta la factura.', 409)
      }
      const { data: files, error } = await invoices.select('solicitud,respuesta_xml').eq('pedido_id', id).single()
      if (error) throw error
      return json({ invoiceBase64: files.solicitud.comprobanteXml, responseXml: files.respuesta_xml })
    }

    const settings = getConfig()
    if (data.action === 'refresh') {
      if (!existing) return json({ error: 'Este pedido todavía no tiene factura.' }, 404)
      if (existing.ambiente !== settings.environment) throw new InvoiceError('La factura pertenece a otro ambiente.')
      if (['aceptado', 'rechazado', 'error'].includes(existing.estado)) return json(existing)
      const result = await getStatus(await authenticate(settings), existing.clave)
      if (result.clave !== existing.clave) throw new InvoiceError('Hacienda devolvió una clave diferente.', 502)
      const updated = await invoices.update({ estado: result.status, respuesta_xml: result.responseXml ?? null })
        .eq('pedido_id', id).eq('estado', existing.estado).select(projection).maybeSingle()
      if (updated.error) throw updated.error
      if (updated.data) return json(updated.data)
      const current = await invoices.select(projection).eq('pedido_id', id).single()
      if (current.error) throw current.error
      return json(current.data)
    }

    if (existing) return json({ error: 'Ya existe una factura para este pedido. Consulta su estado.' }, 409)
    if (data.action === 'issue' && data.environment !== settings.environment) {
      throw new InvoiceError('El ambiente cambió. Vuelve a revisar la factura.')
    }
    const { data: order, error: orderError } = await db.from('pedidos')
      .select('estado,total,detalle_pedido(id,cantidad,precio_unitario,productos(nombre))')
      .eq('id', id).order('id', { referencedTable: 'detalle_pedido' }).maybeSingle()
    if (orderError) throw orderError
    if (!order || !['pagado', 'enviado', 'entregado'].includes(order.estado)) {
      throw new InvoiceError('Solo se pueden facturar pedidos pagados, enviados o entregados.')
    }
    const candidate = createDocument(
      settings, data.invoice, order.detalle_pedido as unknown as OrderLine[], Number(order.total),
    )
    const validated = FacturaElectronicaSchema.safeParse(candidate)
    if (!validated.success || !validateFacturaInput(validated.data).valid) {
      throw new InvoiceError('Revisa los datos fiscales de la factura y las unidades de medida.')
    }
    const draft = validated.data
    const previewXml = buildFacturaXml(draft)
    if (!(await validateDocumentXml(previewXml)).valid) throw new InvoiceError('La factura no cumple el esquema XML de Hacienda.')
    const total = draft.resumenFactura.totalComprobante
    if (data.action === 'preview') return json({ issuer: settings.issuer.nombre, environment: settings.environment, total })

    const issuerId = settings.issuer.identificacion.numero
    const pin = env('HACIENDA_P12_PIN')
    const certificate = Buffer.from(env('HACIENDA_P12_BASE64'), 'base64')
    const http = await authenticate(settings)
    const counter = await db.rpc('reservar_consecutivo_factura', {
      p_serie: [settings.environment, issuerId, settings.branch, settings.terminal].join(':'),
      p_ultimo_anterior: settings.sequenceOffset,
    })
    if (counter.error) throw counter.error
    const doc = {
      ...draft,
      ...documentNumber(settings, new Date(draft.fechaEmision), Number(counter.data)),
    }
    const signed = await signXml(buildFacturaXml(doc), certificate, pin)
    if (!(await validateDocumentXml(signed, { requireSignature: true })).valid) {
      throw new InvoiceError('No se pudo validar la firma del comprobante.', 503)
    }
    const submission: SubmissionRequest = {
      clave: doc.clave, fecha: doc.fechaEmision, emisor: identification(settings.issuer.identificacion),
      receptor: identification(data.invoice.receiver.identificacion), comprobanteXml: Buffer.from(signed).toString('base64'),
    }
    const saved = await invoices.insert({
      pedido_id: id, clave: doc.clave, consecutivo: doc.numeroConsecutivo,
      emisor: settings.issuer.identificacion.numero,
      ambiente: settings.environment, estado: 'por_confirmar', total, solicitud: submission,
    }).select(projection).single()
    if (saved.error?.code === '23505') return json({ error: 'Ya hay una emisión registrada. Consulta su estado.' }, 409)
    if (saved.error) throw saved.error

    try {
      await submitDocument(http, submission)
    } catch {
      return json(saved.data)
    }
    const result = await invoices.update({ estado: 'recibido' }).eq('pedido_id', id)
      .eq('estado', 'por_confirmar').select(projection).maybeSingle()
    return json(result.data ?? saved.data)
  } catch (error) {
    if (error instanceof InvoiceError) return json({ error: error.message }, error.status)
    if (error instanceof SyntaxError) return json({ error: 'Revisa el formato de la solicitud o configuración.' }, 422)
    return json({ error: 'No se pudo completar la operación. Si ya enviaste la factura, consulta su estado.' }, 502)
  }
})
