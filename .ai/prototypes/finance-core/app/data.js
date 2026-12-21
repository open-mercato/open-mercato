/* Shared fixtures of the working prototype. All records are synthetic. Views mutate them through store.update(). */

export function createInitialData() {
  return {
    today: '2026-09-25',
    clock: '14:45',
    user: { name: 'Anna Kowalska', role: 'Główna księgowa' },
    tenant: 'Acme Corp Tenant',
    organization: 'Acme Polska',
    selectedPeriod: '2026-09',
    counters: {},

    periods: [
      { id: '2026-07', status: 'closed', closedBy: 'Marta Wiśniewska', closedOn: '2026-08-10' },
      { id: '2026-08', status: 'open', closing: { checks: { bank: true, invoices: true, recurring: true, balances: true, approval: false }, submitted: false, approved: false, difference: 0 } },
      { id: '2026-09', status: 'open', closing: { checks: { bank: false, invoices: false, recurring: false, balances: false, approval: false }, submitted: false, approved: false, difference: 0 } },
      { id: '2026-10', status: 'open', closing: { checks: { bank: false, invoices: false, recurring: false, balances: false, approval: false }, submitted: false, approved: false, difference: 0 } },
    ],

    accounts: [
      { number: '101-01', name: 'Kasa PLN', type: 'Aktywa', side: 'Winien', group: 'Aktywa', balance: 18450, status: 'Aktywne' },
      { number: '131-01', name: 'Rachunek bankowy', type: 'Aktywa', side: 'Winien', group: 'Aktywa', balance: 824180, status: 'Aktywne' },
      { number: '201-01', name: 'Odbiorcy', type: 'Aktywa', side: 'Winien', group: 'Aktywa', balance: 218450, status: 'Aktywne' },
      { number: '300-01', name: 'Towary', type: 'Aktywa', side: 'Winien', group: 'Aktywa', balance: 645200, status: 'Aktywne' },
      { number: '202-01', name: 'Dostawcy', type: 'Pasywa', side: 'Ma', group: 'Pasywa i kapitał', balance: 342870, status: 'Aktywne' },
      { number: '800-01', name: 'Kapitał podstawowy', type: 'Pasywa', side: 'Ma', group: 'Pasywa i kapitał', balance: 500000, status: 'Aktywne' },
      { number: '700-01', name: 'Przychody ze sprzedaży', type: 'Przychody', side: 'Ma', group: 'Przychody', balance: 2481900, status: 'Aktywne' },
      { number: '402-10', name: 'Usługi obce', type: 'Koszty', side: 'Winien', group: 'Koszty', balance: 184300, status: 'Aktywne' },
      { number: '402-20', name: 'Usługi doradcze', type: 'Koszty', side: 'Winien', group: 'Koszty', balance: 42600, status: 'Aktywne' },
      { number: '202-04', name: 'Dostawcy', type: 'Pasywa', side: 'Ma', group: 'Pasywa i kapitał', balance: 12300, status: 'Aktywne' },
      { number: '201-02', name: 'Rozrachunki z klientem', type: 'Aktywa', side: 'Winien', group: 'Aktywa', balance: 34240, status: 'Aktywne' },
      { number: '750-01', name: 'Dodatnie różnice kursowe', type: 'Przychody', side: 'Ma', group: 'Przychody', balance: 0, status: 'Aktywne' },
      { number: '403-01', name: 'Opłaty bankowe', type: 'Koszty', side: 'Winien', group: 'Koszty', balance: 1260, status: 'Aktywne' },
    ],
    accountRecent: ['402-10', '402-20', '202-04'],
    costCenters: ['IT', 'LOG', 'ADM', 'Bez centrum'],

    accountBalanceSeries: { '131-01': [80, 160, 250, 340, 430, 520, 600, 700, 824] },
    accountOperations: [
      { id: 'op-1', title: 'Wpłata od klienta', ref: 'FS/2026/091', amount: 34720, date: '2026-09-25', route: '/naleznosci/rozliczenie/PAY-1' },
      { id: 'op-2', title: 'Przelew do dostawcy', ref: 'FV/88/09/2026', amount: -12300, date: '2026-09-25', route: '/zobowiazania/FV-88-09-2026' },
      { id: 'op-3', title: 'Opłata bankowa', ref: 'Prowizja rachunku', amount: -42, date: '2026-09-24', route: '/bank' },
      { id: 'op-4', title: 'Wpłata od klienta', ref: 'FS/2026/088', amount: 8400, date: '2026-09-23', route: '/naleznosci/rozliczenie/PAY-1' },
    ],

    journalTemplates: [
      { id: 'tpl-1', name: 'Korekta kosztu usług obcych', lines: [{ account: '402-10', description: 'Usługi IT', center: 'IT', debit: 0, credit: 0 }, { account: '202-04', description: 'Dostawca', center: 'Bez centrum', debit: 0, credit: 0 }] },
      { id: 'tpl-2', name: 'Opłata bankowa', lines: [{ account: '403-01', description: 'Prowizja', center: 'Bez centrum', debit: 0, credit: 0 }, { account: '131-01', description: 'Rachunek operacyjny', center: 'Bez centrum', debit: 0, credit: 0 }] },
    ],
    journalEntries: [
      {
        id: 'JE-1', number: 'PK/09/2026/042', status: 'posted', type: 'Korygujący', eventDate: '2026-09-25', postingDate: '2026-09-25', period: '2026-09',
        description: 'Korekta kosztu usług IT za wrzesień', reference: 'FV/09/2026/118', currency: 'PLN', attachments: [],
        lines: [
          { account: '402-10', description: 'Usługi IT', center: 'IT', debit: 12300, credit: 0 },
          { account: '202-04', description: 'TechNova sp. z o.o.', center: 'Bez centrum', debit: 0, credit: 12300 },
        ],
      },
      {
        id: 'JE-2', number: 'PK/08/2026/039', status: 'posted', type: 'Korygujący', eventDate: '2026-08-28', postingDate: '2026-08-28', period: '2026-08',
        description: 'Przeksięgowanie kosztów logistyki', reference: 'FV/08/2026/097', currency: 'PLN', attachments: [],
        lines: [
          { account: '402-10', description: 'Usługi logistyczne', center: 'LOG', debit: 8400, credit: 0 },
          { account: '202-01', description: 'LogiTrans', center: 'Bez centrum', debit: 0, credit: 8400 },
        ],
      },
    ],

    purchaseInvoices: [
      {
        id: 'FV-88-09-2026', number: 'FV/88/09/2026', supplier: 'TechNova sp. z o.o.', issueDate: '2026-09-24', dueDate: '2026-10-14', currency: 'PLN',
        status: 'control', // control | approval | approved | paid
        lines: [{ description: 'Usługi IT, wrzesień', account: '402-10', center: 'IT', gross: 12300 }],
        document: { name: 'FV-88-09-2026.pdf', pages: 1, added: '2026-09-24' },
        orderId: 'PO-2026-1094', receiptId: 'OU-2026-0187',
        controls: { duplicate: 'Nie wykryto', order: 'Zgodne', approval: 'Oczekuje' },
        controlNote: '', justification: '',
        correctionRequest: null,
      },
      { id: 'FV-219', number: 'FV/219', supplier: 'Cloud Services', issueDate: '2026-09-10', dueDate: '2026-09-28', currency: 'PLN', status: 'approved', lines: [{ description: 'Hosting', account: '402-10', center: 'IT', gross: 48250 }], document: null, orderId: null, receiptId: null, controls: { duplicate: 'Nie wykryto', order: 'Brak', approval: 'Zatwierdzono' }, controlNote: '', justification: '' },
      { id: 'FV-412', number: 'FV/412', supplier: 'LogiTrans', issueDate: '2026-09-12', dueDate: '2026-09-29', currency: 'PLN', status: 'approved', lines: [{ description: 'Transport', account: '402-10', center: 'LOG', gross: 24960 }], document: null, orderId: null, receiptId: null, controls: { duplicate: 'Nie wykryto', order: 'Brak', approval: 'Zatwierdzono' }, controlNote: '', justification: '' },
      { id: 'FV-091', number: 'FV/091', supplier: 'Office Partner', issueDate: '2026-09-15', dueDate: '2026-09-30', currency: 'PLN', status: 'approved', lines: [{ description: 'Materiały biurowe', account: '402-10', center: 'ADM', gross: 18900 }], document: null, orderId: null, receiptId: null, controls: { duplicate: 'Nie wykryto', order: 'Brak', approval: 'Zatwierdzono' }, controlNote: '', justification: '' },
      { id: 'FV-580', number: 'FV/580', supplier: 'Market Supply', issueDate: '2026-09-16', dueDate: '2026-09-30', currency: 'PLN', status: 'approved', lines: [{ description: 'Towary', account: '300-01', center: 'Bez centrum', gross: 87600 }], document: null, orderId: null, receiptId: null, controls: { duplicate: 'Nie wykryto', order: 'Brak', approval: 'Zatwierdzono' }, controlNote: '', justification: '' },
      { id: 'FV-144', number: 'FV/144', supplier: 'Data Systems', issueDate: '2026-09-18', dueDate: '2026-09-30', currency: 'PLN', status: 'approved', lines: [{ description: 'Licencje', account: '402-10', center: 'IT', gross: 15480 }], document: null, orderId: null, receiptId: null, controls: { duplicate: 'Nie wykryto', order: 'Brak', approval: 'Zatwierdzono' }, controlNote: '', justification: '' },
    ],
    purchaseOrders: [
      { id: 'PO-2026-1094', supplier: 'TechNova sp. z o.o.', lines: [{ description: 'Prace wdrożeniowe', qty: 8, unit: 'h', price: 1230 }, { description: 'Wsparcie techniczne', qty: 2, unit: 'h', price: 1230 }] },
      { id: 'PO-2026-1101', supplier: 'TechNova sp. z o.o.', lines: [{ description: 'Prace wdrożeniowe', qty: 8, unit: 'h', price: 1130 }, { description: 'Wsparcie techniczne', qty: 2, unit: 'h', price: 1130 }] },
    ],
    serviceReceipts: [
      { id: 'OU-2026-0187', orderId: 'PO-2026-1094', date: '2026-09-23', lines: [{ description: 'Prace wdrożeniowe', qty: 8 }, { description: 'Wsparcie techniczne', qty: 2 }] },
      { id: 'OU-2026-0186', orderId: 'PO-2026-1094', date: '2026-09-22', lines: [{ description: 'Prace wdrożeniowe', qty: 6 }, { description: 'Wsparcie techniczne', qty: 2 }] },
    ],
    invoiceControl: { priceToleranceAbs: 615, invoiceLines: [{ description: 'Prace wdrożeniowe', qty: 8, unit: 'h', price: 1230 }, { description: 'Wsparcie techniczne', qty: 2, unit: 'h', price: 1230 }] },

    salesInvoices: [
      { id: 'FS-2026-091', number: 'FS/2026/091', customer: 'Nord GmbH', issueDate: '2026-09-24', dueDate: '2026-10-14', currency: 'EUR', rate: 4.28, status: 'ready', lines: [{ description: 'Licencje i wsparcie', account: '700-01', amount: 8000 }], orderId: 'SO-2026-441', paid: 0 },
      { id: 'FS-2026-094', number: 'FS/2026/094', customer: 'Nord GmbH', issueDate: '2026-09-10', dueDate: '2026-09-25', currency: 'EUR', rate: 4.28, status: 'sent', lines: [{ description: 'Wdrożenie', account: '700-01', amount: 6400 }], orderId: 'SO-2026-430', paid: 0 },
      { id: 'FS-2026-087', number: 'FS/2026/087', customer: 'Nord GmbH', issueDate: '2026-09-02', dueDate: '2026-09-24', currency: 'EUR', rate: 4.28, status: 'sent', lines: [{ description: 'Szkolenie', account: '700-01', amount: 1250 }], orderId: 'SO-2026-418', paid: 0 },
      { id: 'FS-2026-088', number: 'FS/2026/088', customer: 'Acme Polska', issueDate: '2026-09-03', dueDate: '2026-09-23', currency: 'PLN', rate: 1, status: 'paid', lines: [{ description: 'Usługi', account: '700-01', amount: 8400 }], orderId: 'SO-2026-419', paid: 8400 },
    ],
    payments: [
      { id: 'PAY-1', customer: 'Nord GmbH', date: '2026-09-25', currency: 'EUR', amount: 8000, rate: 4.34, allocations: { 'FS-2026-094': 6400, 'FS-2026-087': 1250 }, overpaymentMode: 'account', status: 'draft' },
      { id: 'PAY-2', customer: 'Nord GmbH', date: '2026-09-25', currency: 'EUR', amount: 3000, rate: 4.34, allocations: { 'FS-2026-094': 3000, 'FS-2026-087': 0 }, overpaymentMode: 'account', status: 'draft' },
    ],
    customerCredit: { 'Nord GmbH': 0 },
    fxSettlements: [
      { id: 'FX-1', invoiceId: 'FS-2026-091', paymentDate: '2026-09-25', paymentRate: 4.34, postingDate: '2026-09-25', status: 'pending' },
    ],

    bankAccounts: [{ id: '131-01', name: 'Rachunek operacyjny PLN', currency: 'PLN' }],
    bankStatements: [
      {
        id: 'WB/09/2026', accountId: '131-01', from: '2026-09-23', to: '2026-09-25', bankBalance: 824180, ledgerBalance: 824222, status: 'open',
        operations: [
          { id: 'BO-1', date: '2026-09-24', title: 'Opłata bankowa', ref: '292630102', amount: -42, status: 'missing', matchedEntry: null },
          { id: 'BO-2', date: '2026-09-25', title: 'TechNova sp. z o.o.', ref: '292630143', amount: -12300, status: 'proposed', proposedInvoice: 'FV-88-09-2026', matchedEntry: null },
          { id: 'BO-3', date: '2026-09-23', title: 'Acme Polska', ref: '292630087', amount: 8400, status: 'matched', matchedEntry: 'FS-2026-088' },
        ],
      },
      { id: 'WB/08/2026', accountId: '131-01', from: '2026-08-01', to: '2026-08-31', bankBalance: 701900, ledgerBalance: 701900, status: 'reconciled', operations: [] },
    ],

    paymentBatch: {
      id: 'PP/2026/0925', sourceAccount: '131-01', executionDate: '2026-09-30', approver: 'Skarbnik', status: 'draft', // draft | approval | approved
      transfers: [
        { invoiceId: 'FV-88-09-2026', recipient: 'TechNova', account: 'PL … 1482', due: '2026-09-30', amount: 12300 },
        { invoiceId: 'FV-219', recipient: 'Cloud Services', account: 'PL … 6701', due: '2026-09-28', amount: 48250 },
        { invoiceId: 'FV-412', recipient: 'LogiTrans', account: 'PL … 4099', due: '2026-09-29', amount: 24960 },
        { invoiceId: 'FV-091', recipient: 'Office Partner', account: 'PL … 5713', due: '2026-09-30', amount: 18900 },
        { invoiceId: 'FV-580', recipient: 'Market Supply', account: 'PL … 8120', due: '2026-09-30', amount: 87600 },
        { invoiceId: 'FV-144', recipient: 'Data Systems', account: 'PL … 3931', due: '2026-09-30', amount: 15480 },
        { invoiceId: 'FV-301', recipient: 'Biuro Plus', account: 'PL … 2210', due: '2026-09-30', amount: 6200 },
        { invoiceId: 'FV-302', recipient: 'Energia SA', account: 'PL … 7781', due: '2026-09-30', amount: 21400 },
        { invoiceId: 'FV-303', recipient: 'Telekom', account: 'PL … 9034', due: '2026-09-30', amount: 3980 },
        { invoiceId: 'FV-304', recipient: 'Flota Sp. z o.o.', account: 'PL … 1150', due: '2026-09-30', amount: 44800 },
        { invoiceId: 'FV-305', recipient: 'Szkolenia Pro', account: 'PL … 6612', due: '2026-09-30', amount: 12600 },
        { invoiceId: 'FV-306', recipient: 'Serwis IT', account: 'PL … 4471', due: '2026-09-30', amount: 46400 },
      ],
      availableFunds: 824180,
    },

    /* Dashboard / reports series by month index 0..8 (Jan..Sep), thousands PLN */
    cashflow: { inflow: [221, 248, 268, 236, 274, 292, 318, 335, 286], outflow: [196, 210, 228, 212, 226, 244, 258, 240, 225] },
    revenueCost: { revenue: [224, 252, 272, 240, 278, 296, 322, 338, 286], cost: [198, 212, 230, 214, 228, 246, 260, 242, 225.54] },
    vat: { due: [352, 376, 388, 368, 384, 402, 396, 408, 423.798], input: [236, 248, 256, 244, 258, 262, 268, 276, 281.55] },
    budgetSeries: { plan: [300, 300, 300, 300, 300, 300, 300, 300, 300], actual: [236, 248, 260, 262, 282, 296, 318, 330, 340] },
    bankBalances: { total: 1284360, overdue: 218450, due7: 342870 },

    reports: [
      { id: 'R-1', name: 'Bilans', scope: 'Aktywa i pasywa', format: 'PDF', date: '2026-09-30', label: '30 wrz' },
      { id: 'R-2', name: 'Rachunek wyników', scope: 'Przychody i koszty', format: 'PDF', date: '2026-09-25', label: 'wrz 2026' },
      { id: 'R-3', name: 'Przepływy pieniężne', scope: 'Działalność operacyjna', format: 'PDF', date: '2026-09-25', label: 'wrz 2026' },
      { id: 'R-4', name: 'Obroty i salda', scope: 'Konta księgi głównej', format: 'XLSX', date: '2026-09-25', label: 'wrz 2026' },
    ],
    reportSchedules: [],

    taxCodes: [
      { code: 'VAT23', name: 'stawka podstawowa', rate: '23%', kind: 'Sprzedaż', group: 'VAT sprzedaż', from: '2026-01-01', status: 'Aktywny' },
      { code: 'VAT8', name: 'stawka obniżona', rate: '8%', kind: 'Sprzedaż', group: 'VAT sprzedaż', from: '2026-01-01', status: 'Aktywny' },
      { code: 'VAT5', name: 'stawka obniżona', rate: '5%', kind: 'Sprzedaż', group: 'VAT sprzedaż', from: '2026-01-01', status: 'Aktywny' },
      { code: 'VAT0', name: 'eksport', rate: '0%', kind: 'Sprzedaż', group: 'VAT sprzedaż', from: '2026-01-01', status: 'Aktywny' },
      { code: 'VAT23-Z', name: 'zakup krajowy', rate: '23%', kind: 'Zakupy', group: 'VAT zakupy', from: '2026-01-01', status: 'Aktywny' },
      { code: 'VAT8-Z', name: 'zakup krajowy', rate: '8%', kind: 'Zakupy', group: 'VAT zakupy', from: '2026-01-01', status: 'Aktywny' },
      { code: 'ZW', name: 'sprzedaż zwolniona', rate: 'zw.', kind: 'Zwolnienie', group: 'Zwolnienia', from: '2026-01-01', status: 'Aktywny' },
    ],
    vatSummary: { due: 423798, input: 281550, netSales: 1842600, corrections: 1200, eu: 0, status: 'Robocze' },

    currencies: [
      { code: 'PLN', name: 'złoty polski', rate: 1, source: 'Waluta bazowa', updated: '2026-09-25', status: 'Aktywna', group: 'Waluty europejskie', history: [{ date: '2026-09-25', rate: 1 }] },
      { code: 'EUR', name: 'euro', rate: 4.28, source: 'NBP tabela A', updated: '2026-09-25', status: 'Aktywna', group: 'Waluty europejskie', history: [{ date: '2026-09-25', rate: 4.28 }, { date: '2026-09-24', rate: 4.3 }, { date: '2026-09-23', rate: 4.27 }] },
      { code: 'GBP', name: 'funt', rate: 4.91, source: 'NBP tabela A', updated: '2026-09-25', status: 'Aktywna', group: 'Waluty europejskie', history: [{ date: '2026-09-25', rate: 4.91 }, { date: '2026-09-24', rate: 4.89 }] },
      { code: 'CHF', name: 'frank', rate: 4.56, source: 'NBP tabela A', updated: '2026-09-25', status: 'Aktywna', group: 'Waluty europejskie', history: [{ date: '2026-09-25', rate: 4.56 }, { date: '2026-09-24', rate: 4.55 }] },
      { code: 'USD', name: 'dolar', rate: 3.64, source: 'NBP tabela A', updated: '2026-09-25', status: 'Aktywna', group: 'Waluty pozostałe', history: [{ date: '2026-09-25', rate: 3.64 }, { date: '2026-09-24', rate: 3.66 }] },
      { code: 'CZK', name: 'korona', rate: 0.176, source: 'NBP tabela A', updated: '2026-09-25', status: 'Aktywna', group: 'Waluty pozostałe', history: [{ date: '2026-09-25', rate: 0.176 }] },
      { code: 'JPY', name: 'jen', rate: 0.025, source: 'Ręczny', updated: '2026-09-24', status: 'Aktywna', group: 'Kursy ręczne', history: [{ date: '2026-09-24', rate: 0.025 }] },
    ],

    budgets: [
      { id: 'B-IT', name: 'Budżet działu IT', center: 'IT', year: 2026, annualLimit: 1440000, monthlyLimit: 120000, used: 105000 },
      { id: 'B-LOG', name: 'Budżet logistyki', center: 'LOG', year: 2026, annualLimit: 960000, monthlyLimit: 80000, used: 61400 },
      { id: 'B-ADM', name: 'Budżet administracji', center: 'ADM', year: 2026, annualLimit: 480000, monthlyLimit: 40000, used: 27200 },
    ],
    budgetTotals: { annual: 3600000, spent: 2592000, planToDate: 2700000 },
    purchaseRequests: [
      { id: 'ZK/2026/221', subject: 'Usługi IT', amount: 24600, center: 'IT', period: '2026-09', justification: 'Dodatkowe prace wdrożeniowe', status: 'draft', date: '2026-09-25', title: 'Zakup usług IT' },
      { id: 'ZK/2026/218', subject: 'Koszty logistyczne', amount: 18600, center: 'LOG', period: '2026-09', justification: '', status: 'approval', date: '2026-09-25', title: 'Koszty logistyczne' },
      { id: 'ZK/2026/214', subject: 'Sprzęt biurowy', amount: 8400, center: 'ADM', period: '2026-09', justification: '', status: 'approved', date: '2026-09-24', title: 'Sprzęt biurowy' },
      { id: 'ZK/2026/209', subject: 'Licencje zespołu', amount: 9600, center: 'IT', period: '2026-09', justification: '', status: 'approved', date: '2026-09-23', title: 'Licencje zespołu' },
    ],

    approvalRules: {
      organization: 'Acme Polska', validFrom: '2026-09-26', substitution: 'Według ustawień organizacji', status: 'needs_update',
      rules: [
        { id: 'AR-1', document: 'Faktura zakupu', threshold: 'Do 10 000', approver: 'Kierownik działu', state: 'Włączona' },
        { id: 'AR-2', document: 'Faktura zakupu', threshold: 'Powyżej 10 000', approver: 'Kierownik + kontroler', state: 'Włączona' },
        { id: 'AR-3', document: 'Paczka płatności', threshold: 'Każda kwota', approver: 'Skarbnik', state: 'Włączona' },
        { id: 'AR-4', document: 'Korekta księgowa', threshold: 'Każda kwota', approver: 'Kontroler finansowy', state: 'Włączona' },
        { id: 'AR-5', document: 'Przekroczenie limitu', threshold: 'Ponad limit', approver: 'Dyrektor finansowy', state: 'Do aktualizacji' },
      ],
    },
    approvalQueue: [],

    auditLog: [
      { id: 'A-1', date: '2026-09-25', time: '14:42', event: 'Zaksięgowano PK/09/2026/042', user: 'Anna Kowalska', object: 'Zapis księgowy', result: 'Zapisano', route: '/ksiega/zapis/JE-1' },
      { id: 'A-2', date: '2026-09-25', time: '13:18', event: 'Zmieniono konto 202-04', user: 'Piotr Nowak', object: 'Plan kont', result: 'Zapisano', route: '/ksiega/plan-kont' },
      { id: 'A-3', date: '2026-09-25', time: '11:05', event: 'Zaakceptowano FV/88', user: 'Anna Kowalska', object: 'Faktura zakupu', result: 'Zatwierdzono', route: '/zobowiazania/FV-88-09-2026' },
      { id: 'A-4', date: '2026-09-25', time: '09:24', event: 'Uzgodniono rachunek PLN', user: 'Marta Wiśniewska', object: 'Wyciąg bankowy', result: 'Zapisano', route: '/bank' },
      { id: 'A-5', date: '2026-09-24', time: '16:30', event: 'Dodano fakturę FV/88', user: 'Piotr Nowak', object: 'Zobowiązania', result: 'Zapisano', route: '/zobowiazania/FV-88-09-2026' },
      { id: 'A-6', date: '2026-09-24', time: '12:06', event: 'Zmieniono kurs EUR', user: 'Anna Kowalska', object: 'Waluty', result: 'Zapisano', route: '/waluty' },
      { id: 'A-7', date: '2026-09-23', time: '17:41', event: 'Zamknięto okres sierpień', user: 'Marta Wiśniewska', object: 'Okres księgowy', result: 'Zatwierdzono', route: '/zamkniecie' },
    ],

    todos: [
      { id: 'todo-1', label: 'Sprawdź faktury', count: 2, route: '/zobowiazania/FV-88-09-2026/kontrola' },
      { id: 'todo-2', label: 'Zaakceptuj płatności', count: 3, route: '/platnosci' },
      { id: 'todo-3', label: 'Uzgodnij operację', count: 1, route: '/bank' },
    ],
  }
}
