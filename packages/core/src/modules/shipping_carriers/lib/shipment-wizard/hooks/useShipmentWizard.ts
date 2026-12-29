import * as React from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import {
  fetchProviders,
  fetchOrderAddresses,
  fetchRates,
  createShipment,
  fetchDropOffPoints,
  fetchCarrierShipments,
} from './shipmentApi'
import type { CreateShipmentParams } from './shipmentApi'
import type {
  WizardStep,
  Provider,
  Address,
  PackageDimension,
  ShippingRate,
  LabelFormat,
  DocumentAddress,
  ContactInfo,
  DropOffPoint,
} from '../types'

const EMPTY_ADDRESS: Address = { countryCode: '', postalCode: '', city: '', line1: '' }
const EMPTY_CONTACT: ContactInfo = { phone: '', email: '' }
const DEFAULT_PACKAGE: PackageDimension = { weightKg: 1, lengthCm: 20, widthCm: 15, heightCm: 10 }

const buildAddressFromDocument = (doc: DocumentAddress): Address => ({
  countryCode: doc.country ?? '',
  postalCode: doc.postal_code ?? '',
  city: doc.city ?? '',
  line1: doc.address_line1,
  line2: doc.address_line2 ?? undefined,
})

const isAddressValid = (addr: Address) =>
  addr.countryCode.length >= 2 &&
  addr.postalCode.length > 0 &&
  addr.city.length > 0 &&
  addr.line1.length > 0

const isPackageValid = (pkg: PackageDimension) =>
  pkg.weightKg > 0 && pkg.lengthCm > 0 && pkg.widthCm > 0 && pkg.heightCm > 0

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const PHONE_REGEX = /^[+\d][\d\s\-().]{6,}$/

const isEmailValid = (email: string) => email === '' || EMAIL_REGEX.test(email)
const isPhoneValid = (phone: string) => phone === '' || PHONE_REGEX.test(phone)

export type ExistingShipmentsStatus = 'idle' | 'loading' | 'loaded' | 'error'

export type ShipmentWizard = {
  step: WizardStep
  backHref: string
  hasOrderId: boolean

  // Provider step
  providers: Provider[]
  isLoadingProviders: boolean
  providerError: string | null
  selectedProvider: string | null

  // Configure step
  origin: Address
  destination: Address
  packages: PackageDimension[]
  labelFormat: LabelFormat
  senderContact: ContactInfo
  receiverContact: ContactInfo
  targetPoint: string
  c2cSendingMethod: string
  isFetchingRates: boolean
  canProceedFromConfigure: boolean
  senderContactErrors: { email: string | null; phone: string | null }
  receiverContactErrors: { email: string | null; phone: string | null }

  // Drop-off point search
  dropOffPointQuery: string
  dropOffPoints: DropOffPoint[]
  isFetchingDropOffPoints: boolean
  dropOffPointsError: string | null

  // Confirm step
  rates: ShippingRate[]
  ratesError: string | null
  selectedRate: ShippingRate | null
  historyStatus: ExistingShipmentsStatus
  existingShipmentCount: number | null
  historyError: string | null
  repeatAcknowledged: boolean
  historyChangedNotice: boolean
  isSubmitting: boolean

  // Actions
  goToStep: (step: WizardStep) => void
  handleProviderSelect: (providerKey: string) => void
  handleConfigureNext: () => void
  handleSubmit: () => void
  setRepeatAcknowledged: (acknowledged: boolean) => void
  retryExistingShipments: () => void
  setOrigin: (address: Address) => void
  setDestination: (address: Address) => void
  setPackages: (packages: PackageDimension[]) => void
  setLabelFormat: (format: LabelFormat) => void
  setSenderContact: (contact: ContactInfo) => void
  setReceiverContact: (contact: ContactInfo) => void
  setTargetPoint: (point: string) => void
  setC2cSendingMethod: (method: string) => void
  setSelectedRate: (rate: ShippingRate) => void
  searchDropOffPoints: (query: string) => void
}

export const useShipmentWizard = (): ShipmentWizard => {
  const t = useT()
  const router = useRouter()
  const searchParams = useSearchParams()
  const { runMutation, retryLastMutation } = useGuardedMutation({
    contextId: 'shipping_carriers.shipment.create',
  })
  const orderId = searchParams?.get('orderId') ?? null

  const [step, setStep] = React.useState<WizardStep>('provider')
  const [providers, setProviders] = React.useState<Provider[]>([])
  const [isLoadingProviders, setIsLoadingProviders] = React.useState(true)
  const [providerError, setProviderError] = React.useState<string | null>(null)
  const [selectedProvider, setSelectedProvider] = React.useState<string | null>(null)

  const [origin, setOrigin] = React.useState<Address>(EMPTY_ADDRESS)
  const [destination, setDestination] = React.useState<Address>(EMPTY_ADDRESS)
  const [packages, setPackages] = React.useState<PackageDimension[]>([DEFAULT_PACKAGE])
  const [labelFormat, setLabelFormat] = React.useState<LabelFormat>('pdf')
  const [senderContact, setSenderContact] = React.useState<ContactInfo>(EMPTY_CONTACT)
  const [receiverContact, setReceiverContact] = React.useState<ContactInfo>(EMPTY_CONTACT)
  const [targetPoint, setTargetPoint] = React.useState<string>('')
  const [c2cSendingMethod, setC2cSendingMethod] = React.useState<string>('')

  const [dropOffPointQuery, setDropOffPointQuery] = React.useState<string>('')
  const [dropOffPoints, setDropOffPoints] = React.useState<DropOffPoint[]>([])
  const [isFetchingDropOffPoints, setIsFetchingDropOffPoints] = React.useState(false)
  const [dropOffPointsError, setDropOffPointsError] = React.useState<string | null>(null)

  const [rates, setRates] = React.useState<ShippingRate[]>([])
  const [isFetchingRates, setIsFetchingRates] = React.useState(false)
  const [ratesError, setRatesError] = React.useState<string | null>(null)
  const [selectedRate, setSelectedRate] = React.useState<ShippingRate | null>(null)

  const [historyStatus, setHistoryStatus] = React.useState<ExistingShipmentsStatus>('idle')
  const [existingShipmentCount, setExistingShipmentCount] = React.useState<number | null>(null)
  const [historyError, setHistoryError] = React.useState<string | null>(null)
  const [repeatAcknowledged, setRepeatAcknowledgedState] = React.useState(false)
  const [historyChangedNotice, setHistoryChangedNotice] = React.useState(false)

  const [isSubmitting, setIsSubmitting] = React.useState(false)

  const historyRequestIdRef = React.useRef(0)
  const historyAbortRef = React.useRef<AbortController | null>(null)
  const currentOrderIdRef = React.useRef<string | null>(orderId)
  const translateRef = React.useRef(t)
  translateRef.current = t

  const backHref = orderId ? `/backend/sales/orders/${orderId}` : '/backend/sales/orders'

  const setRepeatAcknowledged = React.useCallback((acknowledged: boolean) => {
    setRepeatAcknowledgedState(acknowledged)
    if (acknowledged) setHistoryChangedNotice(false)
  }, [])

  const loadExistingShipments = React.useCallback(async (targetOrderId: string) => {
    historyAbortRef.current?.abort()
    const controller = new AbortController()
    historyAbortRef.current = controller
    const requestId = ++historyRequestIdRef.current

    setHistoryStatus('loading')
    setHistoryError(null)
    setHistoryChangedNotice(false)
    setRepeatAcknowledgedState(false)

    const result = await fetchCarrierShipments({
      orderId: targetOrderId,
      page: 1,
      pageSize: 1,
      signal: controller.signal,
    })

    if (
      controller.signal.aborted
      || requestId !== historyRequestIdRef.current
      || currentOrderIdRef.current !== targetOrderId
    ) {
      return
    }

    if (result.ok) {
      setExistingShipmentCount(result.total)
      setHistoryStatus('loaded')
      setHistoryError(null)
    } else if (!result.aborted) {
      setExistingShipmentCount(null)
      setHistoryStatus('error')
      setHistoryError(translateRef.current('shipping_carriers.history.loadFailed', 'Could not load carrier shipments.'))
    }
  }, [])

  React.useEffect(() => {
    const loadProviders = async () => {
      setIsLoadingProviders(true)
      setProviderError(null)
      const result = await fetchProviders()
      if (result.ok) {
        setProviders(result.providers)
      } else {
        setProviderError(t('shipping_carriers.create.error.loadProviders', result.error))
      }
      setIsLoadingProviders(false)
    }
    void loadProviders()
  }, [t])

  React.useEffect(() => {
    if (!orderId) return
    const prefillAddresses = async () => {
      const result = await fetchOrderAddresses(orderId)
      if (!result.ok) return
      const items = result.items
      const shippingAddr =
        items.find((item) => item.purpose === 'shipping') ??
        items.find((item) => item.purpose === 'delivery') ??
        items[0]
      if (shippingAddr) setDestination(buildAddressFromDocument(shippingAddr))
    }
    void prefillAddresses()
  }, [orderId])

  const loadRates = async () => {
    if (!selectedProvider) return
    setIsFetchingRates(true)
    setRatesError(null)
    setRates([])
    setSelectedRate(null)
    const result = await fetchRates({
      providerKey: selectedProvider,
      origin,
      destination,
      packages,
      ...(receiverContact.phone ? { receiverPhone: receiverContact.phone } : {}),
      ...(receiverContact.email ? { receiverEmail: receiverContact.email } : {}),
    })
    if (result.ok) {
      setRates(result.rates)
      if (result.rates.length > 0) setSelectedRate(result.rates[0])
    } else {
      setRatesError(t('shipping_carriers.create.error.fetchRates', result.error))
    }
    setIsFetchingRates(false)
  }

  const idempotencyKeyRef = React.useRef<string | null>(null)
  const idempotencySignatureRef = React.useRef<string | null>(null)

  React.useEffect(() => {
    currentOrderIdRef.current = orderId
    historyAbortRef.current?.abort()
    historyAbortRef.current = null
    historyRequestIdRef.current += 1
    setHistoryStatus('idle')
    setExistingShipmentCount(null)
    setHistoryError(null)
    setRepeatAcknowledgedState(false)
    setHistoryChangedNotice(false)
    idempotencyKeyRef.current = null
    idempotencySignatureRef.current = null
  }, [orderId])

  React.useEffect(() => {
    if (step !== 'confirm' || !orderId) return
    void loadExistingShipments(orderId)
    return () => {
      historyAbortRef.current?.abort()
    }
  }, [step, orderId, loadExistingShipments])

  const retryExistingShipments = React.useCallback(() => {
    if (!orderId) return
    void loadExistingShipments(orderId)
  }, [orderId, loadExistingShipments])

  const handleSubmit = async () => {
    if (!selectedProvider || !selectedRate || !orderId) return
    if (historyStatus !== 'loaded' || existingShipmentCount === null) return
    if (existingShipmentCount > 0 && !repeatAcknowledged) return
    setIsSubmitting(true)
    try {
      historyAbortRef.current?.abort()
      const controller = new AbortController()
      historyAbortRef.current = controller
      const recheckRequestId = ++historyRequestIdRef.current

      const recheck = await fetchCarrierShipments({
        orderId,
        page: 1,
        pageSize: 1,
        signal: controller.signal,
      })

      if (
        controller.signal.aborted
        || recheckRequestId !== historyRequestIdRef.current
        || currentOrderIdRef.current !== orderId
      ) {
        return
      }

      if (!recheck.ok) {
        setExistingShipmentCount(null)
        setHistoryStatus('error')
        setHistoryError(t('shipping_carriers.history.loadFailed', 'Could not load carrier shipments.'))
        setRepeatAcknowledgedState(false)
        setHistoryChangedNotice(false)
        return
      }

      if (recheck.total !== existingShipmentCount) {
        setExistingShipmentCount(recheck.total)
        setHistoryStatus('loaded')
        setHistoryError(null)
        setRepeatAcknowledgedState(false)
        setHistoryChangedNotice(true)
        return
      }

      const payload: CreateShipmentParams = {
        providerKey: selectedProvider,
        orderId,
        origin,
        destination,
        packages,
        serviceCode: selectedRate.serviceCode,
        labelFormat,
        ...(senderContact.phone ? { senderPhone: senderContact.phone } : {}),
        ...(senderContact.email ? { senderEmail: senderContact.email } : {}),
        ...(receiverContact.phone ? { receiverPhone: receiverContact.phone } : {}),
        ...(receiverContact.email ? { receiverEmail: receiverContact.email } : {}),
        ...(targetPoint ? { targetPoint } : {}),
        ...(c2cSendingMethod ? { c2cSendingMethod } : {}),
      }
      // Reuse one idempotency key per confirmed payload so a double-submit or a
      // network-timeout retry de-duplicates server-side; regenerate it when the
      // payload changes so an edited shipment is not rejected as a conflict.
      const signature = JSON.stringify(payload)
      if (idempotencyKeyRef.current === null || idempotencySignatureRef.current !== signature) {
        idempotencyKeyRef.current = crypto.randomUUID()
        idempotencySignatureRef.current = signature
      }
      const submitPayload: CreateShipmentParams = { ...payload, idempotencyKey: idempotencyKeyRef.current }

      const result = await runMutation({
        operation: () => createShipment(submitPayload),
        context: {
          operation: 'create',
          resourceKind: 'shipping_carriers.shipment',
          resourceId: orderId,
          retryLastMutation,
        },
        mutationPayload: submitPayload as unknown as Record<string, unknown>,
      })
      if (result.ok) {
        idempotencyKeyRef.current = null
        idempotencySignatureRef.current = null
        flash(t('shipping_carriers.create.success', 'Shipment created successfully.'), 'success')
        router.push(backHref)
      } else if (result.code === 'idempotency_conflict') {
        flash(
          t(
            'shipping_carriers.create.error.idempotencyConflict',
            'This shipment was already submitted. Refresh the page before retrying.',
          ),
          'error',
        )
      } else {
        flash(t('shipping_carriers.create.error.create', result.error), 'error')
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : t('shipping_carriers.create.error.create', 'Failed to create shipment.')
      flash(t('shipping_carriers.create.error.create', message), 'error')
    } finally {
      setIsSubmitting(false)
    }
  }

  const goToStep = (next: WizardStep) => setStep(next)

  const handleProviderSelect = (providerKey: string) => {
    setSelectedProvider(providerKey)
    goToStep('configure')
  }

  const handleConfigureNext = () => {
    void loadRates().then(() => goToStep('confirm'))
  }

  const searchDropOffPoints = async (query: string) => {
    if (!selectedProvider) return
    setDropOffPointQuery(query)
    setIsFetchingDropOffPoints(true)
    setDropOffPointsError(null)
    const isPostCode = /^\d{2}-?\d{3}$/.test(query.trim())
    const resolvedType = c2cSendingMethod === 'pop' ? 'pop' : 'parcel_locker'
    const result = await fetchDropOffPoints({
      providerKey: selectedProvider,
      ...(isPostCode ? { postCode: query.trim() } : { query: query.trim() }),
      type: resolvedType,
    })
    if (result.ok) {
      setDropOffPoints(result.points)
    } else {
      setDropOffPointsError(t('shipping_carriers.create.error.fetchDropOffPoints', result.error))
      setDropOffPoints([])
    }
    setIsFetchingDropOffPoints(false)
  }

  const canProceedFromConfigure =
    isAddressValid(origin) &&
    isAddressValid(destination) &&
    packages.length > 0 &&
    packages.every(isPackageValid) &&
    isEmailValid(senderContact.email) &&
    isPhoneValid(senderContact.phone) &&
    isEmailValid(receiverContact.email) &&
    isPhoneValid(receiverContact.phone)

  const senderContactErrors = {
    email: !isEmailValid(senderContact.email) ? t('shipping_carriers.create.error.invalidEmail', 'Invalid email address.') : null,
    phone: !isPhoneValid(senderContact.phone) ? t('shipping_carriers.create.error.invalidPhone', 'Invalid phone number.') : null,
  }
  const receiverContactErrors = {
    email: !isEmailValid(receiverContact.email) ? t('shipping_carriers.create.error.invalidEmail', 'Invalid email address.') : null,
    phone: !isPhoneValid(receiverContact.phone) ? t('shipping_carriers.create.error.invalidPhone', 'Invalid phone number.') : null,
  }

  return {
    step,
    backHref,
    hasOrderId: Boolean(orderId),
    providers,
    isLoadingProviders,
    providerError,
    selectedProvider,
    origin,
    destination,
    packages,
    labelFormat,
    senderContact,
    receiverContact,
    targetPoint,
    c2cSendingMethod,
    isFetchingRates,
    canProceedFromConfigure,
    senderContactErrors,
    receiverContactErrors,
    dropOffPointQuery,
    dropOffPoints,
    isFetchingDropOffPoints,
    dropOffPointsError,
    rates,
    ratesError,
    selectedRate,
    historyStatus,
    existingShipmentCount,
    historyError,
    repeatAcknowledged,
    historyChangedNotice,
    isSubmitting,
    goToStep,
    handleProviderSelect,
    handleConfigureNext,
    handleSubmit: () => void handleSubmit(),
    setRepeatAcknowledged,
    retryExistingShipments,
    setOrigin,
    setDestination,
    setPackages,
    setLabelFormat,
    setSenderContact,
    setReceiverContact,
    setTargetPoint,
    setC2cSendingMethod,
    setSelectedRate,
    searchDropOffPoints: (query: string) => void searchDropOffPoints(query),
  }
}
