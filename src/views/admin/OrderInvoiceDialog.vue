<script setup lang="ts">
import { onMounted, ref } from 'vue'
import ModalDialog from '@/components/ui/ModalDialog.vue'
import { invoicesService } from '@/services/invoices.service'
import type { Pedido } from '@/types/database.types'
import type { InvoicePreview, InvoiceStatus } from '@/types/invoice.types'
import { downloadBlob } from '@/utils/exporters'
import { formatCurrency, getErrorMessage } from '@/utils/formatters'
import { invoiceSchema, paymentMethods, type InvoiceInput } from '@/validations/invoice.schema'

const props = defineProps<{ order: Pedido }>()
const emit = defineEmits<{ close: [] }>()
const busy = ref(false)
const checking = ref(false)
const statusUnavailable = ref(false)
const failure = ref('')
const eligible = ['pagado', 'enviado', 'entregado'].includes(props.order.estado)
const invoice = ref<InvoiceStatus | null>(null)
const preview = ref<InvoicePreview | null>(null)
const draft = ref<InvoiceInput | null>(null)
const name = ref([props.order.perfiles?.nombre, props.order.perfiles?.apellido].filter(Boolean).join(' '))
const identificationType = ref('')
const identification = ref('')
const email = ref('')
const activity = ref('')
const claimsTaxCredit = ref(false)
const payment = ref('')
const otherPayment = ref('')
const taxIncluded = ref('')
const lines = ref((props.order.detalle_pedido ?? []).map((line) => ({
  id: line.id, name: line.productos?.nombre, cabys: '', unit: '', tax: '', kind: '',
})))
const taxes = {
  '08': '13%', '04': '4%', '03': '2%', '02': '1%', '09': '0,5%',
  '01': '0% con derecho a crédito', '10': 'Exento', '11': '0% sin derecho a crédito',
}
const states: Record<InvoiceStatus['estado'], string> = {
  por_confirmar: 'Envío por confirmar', recibido: 'Recibido', procesando: 'Procesando',
  aceptado: 'Aceptada', rechazado: 'Rechazada', error: 'Error de Hacienda',
}

async function run(task: () => Promise<void>) {
  busy.value = true
  failure.value = ''
  try {
    await task()
  } catch (error) {
    failure.value = getErrorMessage(error)
  } finally {
    busy.value = false
  }
}

async function read() {
  if (checking.value || busy.value) return
  checking.value = true
  statusUnavailable.value = false
  try {
    invoice.value = await invoicesService.read(props.order.id)
  } catch {
    statusUnavailable.value = true
  } finally {
    checking.value = false
  }
}

function review() {
  if (!eligible || checking.value || busy.value || invoice.value) return
  const result = invoiceSchema.safeParse({
    orderId: props.order.id,
    receiver: {
      nombre: name.value, correoElectronico: email.value,
      identificacion: { tipo: identificationType.value, numero: identification.value },
    },
    receiverActivity: activity.value, receiverClaimsTaxCredit: claimsTaxCredit.value,
    payment: payment.value, otherPayment: otherPayment.value,
    pricesIncludeTax: taxIncluded.value === 'yes',
    lines: lines.value.map((line) => ({ ...line, service: line.kind === 'service' })),
  })
  if (!result.success) {
    failure.value = result.error.issues.find((issue) =>
      ['receiver.identificacion', 'receiverActivity'].includes(issue.path.join('.')),
    )?.message
      ?? 'Revisa la identificación, el correo y los datos fiscales de cada artículo.'
    return
  }
  return run(async () => {
    preview.value = await invoicesService.preview(result.data)
    draft.value = result.data
    statusUnavailable.value = false
  })
}

function issue() {
  const input = draft.value
  const environment = preview.value?.environment
  if (!input || !environment) return
  return run(async () => {
    invoice.value = await invoicesService.issue(input, environment)
    preview.value = null
    draft.value = null
  })
}

function refresh() {
  return run(async () => {
    invoice.value = await invoicesService.refresh(props.order.id)
  })
}

function download(kind: 'invoice' | 'response') {
  const current = invoice.value
  if (!current) return
  return run(async () => {
    const files = await invoicesService.download(props.order.id)
    const content = kind === 'invoice'
      ? Uint8Array.from(window.atob(files.invoiceBase64), (char) => char.charCodeAt(0))
      : files.responseXml
    if (!content) throw new Error('Hacienda no devolvió un XML de respuesta para este comprobante.')
    const filename = kind === 'invoice' ? current.clave + '.xml' : current.clave + '-hacienda.xml'
    downloadBlob(new window.Blob([content], { type: 'application/xml' }), filename)
  })
}

onMounted(read)
</script>

<template>
  <ModalDialog :open="true" :title="`Factura electrónica · Pedido #${order.id}`" wide @close="!busy && emit('close')">
    <p v-if="failure" class="mb-4 text-sm text-red-700" role="alert">{{ failure }}</p>
    <p v-if="busy" class="mb-4 text-sm text-slate-600" role="status">Procesando solicitud…</p>
    <p v-if="checking" class="mb-4 text-sm text-slate-600" role="status">Consultando si el pedido ya tiene factura…</p>
    <div v-if="statusUnavailable" class="mb-4 flex flex-wrap items-center gap-3 rounded-lg bg-amber-50 p-3 text-sm text-amber-950">
      <p role="status">No se pudo consultar si el pedido ya tiene factura. El servicio debe responder para revisar y emitir.</p>
      <button v-if="!preview" type="button" class="btn-secondary" :disabled="busy" @click="read">Volver a consultar</button>
    </div>
    <div v-if="invoice" class="space-y-4">
      <p>{{ states[invoice.estado] }} · {{ invoice.ambiente === 'sandbox' ? 'Pruebas' : 'Producción' }} · {{ formatCurrency(invoice.total) }}</p>
      <p class="break-all text-sm">Clave: {{ invoice.clave }}</p>
      <p class="text-sm">Consecutivo: {{ invoice.consecutivo }}</p>
      <button v-if="['por_confirmar', 'recibido', 'procesando'].includes(invoice.estado)" type="button" class="btn-secondary" :disabled="busy" @click="refresh">Consultar a Hacienda</button>
      <div v-if="invoice.estado === 'aceptado'" class="flex flex-wrap gap-2">
        <button type="button" class="btn-secondary" :disabled="busy" @click="download('invoice')">Descargar factura XML</button>
        <button type="button" class="btn-secondary" :disabled="busy" @click="download('response')">Descargar respuesta XML</button>
      </div>
    </div>
    <div v-else-if="preview && draft" class="space-y-4">
      <p>{{ preview.environment === 'sandbox' ? 'Ambiente de pruebas' : 'Emisión en producción' }}</p>
      <p>Emisor: {{ preview.issuer }}</p>
      <p>Receptor: {{ draft.receiver.nombre }} · {{ draft.receiver.identificacion.numero }}</p>
      <p>Correo: {{ draft.receiver.correoElectronico }}</p>
      <p>{{ draft.lines.length }} líneas · {{ paymentMethods[draft.payment] }} · {{ formatCurrency(preview.total) }}</p>
      <div class="flex flex-wrap justify-end gap-3">
        <button type="button" class="btn-secondary" :disabled="busy" @click="preview = null">Editar datos</button>
        <button type="button" class="btn-secondary" :disabled="busy || checking" @click="read">Consultar estado</button>
        <button type="button" class="btn-primary" :disabled="busy || checking" @click="issue">{{ preview.environment === 'sandbox' ? 'Emitir en pruebas' : 'Emitir factura real' }}</button>
      </div>
    </div>
    <form v-else-if="eligible" class="space-y-5" @submit.prevent="review">
      <fieldset class="grid gap-3 sm:grid-cols-2" :disabled="busy">
        <legend class="mb-3 font-semibold">Datos del receptor</legend>
        <label><span class="label">Nombre o razón social</span><input v-model="name" class="field" required maxlength="100" /></label>
        <label><span class="label">Correo electrónico</span><input v-model="email" class="field" type="email" required maxlength="160" /></label>
        <label><span class="label">Tipo de identificación</span><select v-model="identificationType" class="field" required><option disabled value="">Selecciona</option><option value="01">Cédula física</option><option value="02">Cédula jurídica</option><option value="03">DIMEX</option><option value="04">NITE</option></select></label>
        <label><span class="label">Número de identificación</span><input v-model="identification" class="field" required maxlength="12" /></label>
        <label class="flex items-center gap-2 sm:col-span-2"><input v-model="claimsTaxCredit" type="checkbox" /> El receptor usará la factura para crédito fiscal o gasto deducible</label>
        <label><span class="label">Actividad económica del receptor</span><input v-model="activity" class="field" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" :required="claimsTaxCredit" /></label>
        <label><span class="label">Medio de pago</span><select v-model="payment" class="field" required><option disabled value="">Selecciona</option><option v-for="(label, code) in paymentMethods" :key="code" :value="code">{{ label }}</option></select></label>
        <label v-if="payment === '99'"><span class="label">Descripción del medio de pago</span><input v-model="otherPayment" class="field" required minlength="3" maxlength="100" /></label>
        <label><span class="label">¿Los precios del pedido incluyen IVA?</span><select v-model="taxIncluded" class="field" required><option disabled value="">Selecciona</option><option value="yes">Sí</option><option value="no">No</option></select></label>
      </fieldset>
      <fieldset v-for="line in lines" :key="line.id" class="grid gap-3 rounded-lg border border-slate-200 p-3 sm:grid-cols-2" :disabled="busy">
        <legend class="px-1 font-semibold">{{ line.name }}</legend>
        <label><span class="label">Código CAByS</span><input v-model="line.cabys" class="field" required inputmode="numeric" pattern="[0-9]{13}" maxlength="13" /></label>
        <label><span class="label">Unidad de medida de Hacienda</span><input v-model="line.unit" class="field" required maxlength="20" placeholder="Unid" /></label>
        <label><span class="label">Tipo de artículo</span><select v-model="line.kind" class="field" required><option disabled value="">Selecciona</option><option value="good">Bien</option><option value="service">Servicio</option></select></label>
        <label><span class="label">Tarifa de IVA</span><select v-model="line.tax" class="field" required><option disabled value="">Selecciona</option><option v-for="(label, code) in taxes" :key="code" :value="code">{{ label }}</option></select></label>
      </fieldset>
      <p v-if="!lines.length" class="text-sm text-slate-600">Este pedido no tiene artículos para facturar.</p>
      <button type="submit" class="btn-primary" :disabled="busy || checking || !lines.length">Revisar factura</button>
    </form>
    <p v-else class="text-sm text-slate-600">Solo se pueden facturar pedidos pagados, enviados o entregados.</p>
  </ModalDialog>
</template>
