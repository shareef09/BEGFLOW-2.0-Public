/**
 * BEGFLOW 2.0 — Worldwide Restaurant Locale, Phone, Address, Currency & Time Zone Foundation.
 * Zero external dependencies. No single-country permanent defaults.
 */

export interface CurrencyOption {
  code: string;
  name: string;
  symbol: string;
  minorUnits: number;
}

export const SUPPORTED_CURRENCIES: readonly CurrencyOption[] = [
  { code: 'USD', name: 'US Dollar', symbol: '$', minorUnits: 2 },
  { code: 'EUR', name: 'Euro', symbol: '€', minorUnits: 2 },
  { code: 'GBP', name: 'British Pound', symbol: '£', minorUnits: 2 },
  { code: 'AED', name: 'UAE Dirham', symbol: 'AED', minorUnits: 2 },
  { code: 'INR', name: 'Indian Rupee', symbol: '₹', minorUnits: 2 },
  { code: 'CAD', name: 'Canadian Dollar', symbol: 'CA$', minorUnits: 2 },
  { code: 'AUD', name: 'Australian Dollar', symbol: 'A$', minorUnits: 2 },
  { code: 'SGD', name: 'Singapore Dollar', symbol: 'S$', minorUnits: 2 },
  { code: 'JPY', name: 'Japanese Yen', symbol: '¥', minorUnits: 0 },
  { code: 'SAR', name: 'Saudi Riyal', symbol: 'SAR', minorUnits: 2 },
  { code: 'QAR', name: 'Qatari Riyal', symbol: 'QAR', minorUnits: 2 },
  { code: 'KWD', name: 'Kuwaiti Dinar', symbol: 'KWD', minorUnits: 3 },
  { code: 'BHD', name: 'Bahraini Dinar', symbol: 'BHD', minorUnits: 3 },
  { code: 'OMR', name: 'Omani Rial', symbol: 'OMR', minorUnits: 3 },
  { code: 'CHF', name: 'Swiss Franc', symbol: 'CHF', minorUnits: 2 },
  { code: 'NZD', name: 'New Zealand Dollar', symbol: 'NZ$', minorUnits: 2 },
  { code: 'HKD', name: 'Hong Kong Dollar', symbol: 'HK$', minorUnits: 2 },
  { code: 'MYR', name: 'Malaysian Ringgit', symbol: 'RM', minorUnits: 2 },
  { code: 'THB', name: 'Thai Baht', symbol: '฿', minorUnits: 2 },
  { code: 'IDR', name: 'Indonesian Rupiah', symbol: 'Rp', minorUnits: 0 },
  { code: 'PHP', name: 'Philippine Peso', symbol: '₱', minorUnits: 2 },
  { code: 'VND', name: 'Vietnamese Dong', symbol: '₫', minorUnits: 0 },
  { code: 'KRW', name: 'South Korean Won', symbol: '₩', minorUnits: 0 },
  { code: 'CNY', name: 'Chinese Yuan', symbol: '¥', minorUnits: 2 },
  { code: 'TWD', name: 'New Taiwan Dollar', symbol: 'NT$', minorUnits: 2 },
  { code: 'ZAR', name: 'South African Rand', symbol: 'R', minorUnits: 2 },
  { code: 'BRL', name: 'Brazilian Real', symbol: 'R$', minorUnits: 2 },
  { code: 'MXN', name: 'Mexican Peso', symbol: 'MX$', minorUnits: 2 },
  { code: 'SEK', name: 'Swedish Krona', symbol: 'kr', minorUnits: 2 },
  { code: 'NOK', name: 'Norwegian Krone', symbol: 'kr', minorUnits: 2 },
  { code: 'DKK', name: 'Danish Krone', symbol: 'kr', minorUnits: 2 },
  { code: 'PLN', name: 'Polish Zloty', symbol: 'zł', minorUnits: 2 },
  { code: 'TRY', name: 'Turkish Lira', symbol: '₺', minorUnits: 2 },
  { code: 'ILS', name: 'Israeli Shekel', symbol: '₪', minorUnits: 2 },
  { code: 'EGP', name: 'Egyptian Pound', symbol: 'E£', minorUnits: 2 },
  { code: 'NGN', name: 'Nigerian Naira', symbol: '₦', minorUnits: 2 },
  { code: 'KES', name: 'Kenyan Shilling', symbol: 'KSh', minorUnits: 2 },
  { code: 'GHS', name: 'Ghanaian Cedi', symbol: 'GH₵', minorUnits: 2 },
  { code: 'PKR', name: 'Pakistani Rupee', symbol: 'Rs', minorUnits: 2 },
  { code: 'BDT', name: 'Bangladeshi Taka', symbol: '৳', minorUnits: 2 },
  { code: 'LKR', name: 'Sri Lankan Rupee', symbol: 'Rs', minorUnits: 2 },
  { code: 'NPR', name: 'Nepalese Rupee', symbol: 'Rs', minorUnits: 2 },
  { code: 'ARS', name: 'Argentine Peso', symbol: 'AR$', minorUnits: 2 },
  { code: 'CLP', name: 'Chilean Peso', symbol: 'CL$', minorUnits: 0 },
  { code: 'COP', name: 'Colombian Peso', symbol: 'CO$', minorUnits: 0 },
  { code: 'MAD', name: 'Moroccan Dirham', symbol: 'MAD', minorUnits: 2 },
] as const;

export const SUPPORTED_CURRENCY_CODES: ReadonlySet<string> = new Set(
  SUPPORTED_CURRENCIES.map((c) => c.code),
);

export function isSupportedCurrencyCode(code: string): boolean {
  return SUPPORTED_CURRENCY_CODES.has(code.trim().toUpperCase());
}

export interface CountryAddressFormat {
  addressLineLabel: string;
  addressLinePlaceholder: string;
  addressLine2Label: string;
  addressLine2Placeholder: string;
  cityLabel: string;
  cityPlaceholder: string;
  showRegion: boolean;
  regionLabel: string;
  regionPlaceholder: string;
  showPostalCode: boolean;
  postalLabel: string;
  postalPlaceholder: string;
  /** Optional regex validated when postalCode is provided. Never forces countries that omit postal codes. */
  postalPattern?: RegExp;
  postalFormatHint?: string;
}

export interface CountryTaxSuggestion {
  defaultTaxName: string;
  taxIdLabel: string;
  taxIdPlaceholder: string;
}

export interface CountryOption {
  code: string;
  name: string;
  dialCode: string;
  defaultCurrency: string;
  defaultTimeZone: string;
  addressFormat: CountryAddressFormat;
  taxSuggestion: CountryTaxSuggestion;
  phonePlaceholder: string;
}

const STANDARD_ADDRESS = (
  overrides: Partial<CountryAddressFormat> = {},
): CountryAddressFormat => ({
  addressLineLabel: 'Street address',
  addressLinePlaceholder: '123 Main Street',
  addressLine2Label: 'Suite / unit / building (optional)',
  addressLine2Placeholder: 'Floor 2, Unit B',
  cityLabel: 'City',
  cityPlaceholder: 'City',
  showRegion: true,
  regionLabel: 'State / Province / Region',
  regionPlaceholder: 'Region',
  showPostalCode: true,
  postalLabel: 'Postal code',
  postalPlaceholder: 'Postal code',
  ...overrides,
});

export const COUNTRIES: readonly CountryOption[] = [
  {
    code: 'AE',
    name: 'United Arab Emirates',
    dialCode: '+971',
    defaultCurrency: 'AED',
    defaultTimeZone: 'Asia/Dubai',
    phonePlaceholder: '50 123 4567',
    taxSuggestion: { defaultTaxName: 'VAT', taxIdLabel: 'TRN (Tax Registration Number)', taxIdPlaceholder: '100234567800003' },
    addressFormat: STANDARD_ADDRESS({
      addressLinePlaceholder: 'Unit 4, Al Wasl Road',
      cityLabel: 'City / Area',
      cityPlaceholder: 'Dubai',
      regionLabel: 'Emirate',
      regionPlaceholder: 'Dubai',
      showPostalCode: false,
      postalLabel: 'PO Box (optional)',
      postalPlaceholder: '12345',
    }),
  },
  {
    code: 'AR',
    name: 'Argentina',
    dialCode: '+54',
    defaultCurrency: 'ARS',
    defaultTimeZone: 'America/Argentina/Buenos_Aires',
    phonePlaceholder: '11 2345 6789',
    taxSuggestion: { defaultTaxName: 'IVA', taxIdLabel: 'CUIT', taxIdPlaceholder: '30-12345678-9' },
    addressFormat: STANDARD_ADDRESS({
      cityPlaceholder: 'Buenos Aires',
      regionLabel: 'Province',
      regionPlaceholder: 'CABA',
      postalLabel: 'Postal code (CPA)',
      postalPlaceholder: 'C1002',
    }),
  },
  {
    code: 'AT',
    name: 'Austria',
    dialCode: '+43',
    defaultCurrency: 'EUR',
    defaultTimeZone: 'Europe/Vienna',
    phonePlaceholder: '664 1234567',
    taxSuggestion: { defaultTaxName: 'MwSt', taxIdLabel: 'UID-Nummer', taxIdPlaceholder: 'ATU12345678' },
    addressFormat: STANDARD_ADDRESS({
      cityPlaceholder: 'Vienna',
      showRegion: false,
      postalPlaceholder: '1010',
      postalPattern: /^\d{4}$/,
      postalFormatHint: '4-digit postal code',
    }),
  },
  {
    code: 'AU',
    name: 'Australia',
    dialCode: '+61',
    defaultCurrency: 'AUD',
    defaultTimeZone: 'Australia/Sydney',
    phonePlaceholder: '412 345 678',
    taxSuggestion: { defaultTaxName: 'GST', taxIdLabel: 'ABN', taxIdPlaceholder: '12 345 678 901' },
    addressFormat: STANDARD_ADDRESS({
      addressLinePlaceholder: '42 George Street',
      cityLabel: 'Suburb / City',
      cityPlaceholder: 'Sydney',
      regionLabel: 'State / Territory',
      regionPlaceholder: 'NSW',
      postalLabel: 'Postcode',
      postalPlaceholder: '2000',
      postalPattern: /^\d{4}$/,
      postalFormatHint: '4-digit postcode',
    }),
  },
  {
    code: 'BD',
    name: 'Bangladesh',
    dialCode: '+880',
    defaultCurrency: 'BDT',
    defaultTimeZone: 'Asia/Dhaka',
    phonePlaceholder: '1712 345678',
    taxSuggestion: { defaultTaxName: 'VAT', taxIdLabel: 'BIN', taxIdPlaceholder: '001234567-0101' },
    addressFormat: STANDARD_ADDRESS({
      cityPlaceholder: 'Dhaka',
      regionLabel: 'Division',
      regionPlaceholder: 'Dhaka',
      postalPlaceholder: '1212',
      postalPattern: /^\d{4}$/,
      postalFormatHint: '4-digit postal code',
    }),
  },
  {
    code: 'BE',
    name: 'Belgium',
    dialCode: '+32',
    defaultCurrency: 'EUR',
    defaultTimeZone: 'Europe/Brussels',
    phonePlaceholder: '470 12 34 56',
    taxSuggestion: { defaultTaxName: 'VAT', taxIdLabel: 'VAT Number', taxIdPlaceholder: 'BE0123456789' },
    addressFormat: STANDARD_ADDRESS({
      cityPlaceholder: 'Brussels',
      showRegion: false,
      postalPlaceholder: '1000',
      postalPattern: /^\d{4}$/,
      postalFormatHint: '4-digit postal code',
    }),
  },
  {
    code: 'BH',
    name: 'Bahrain',
    dialCode: '+973',
    defaultCurrency: 'BHD',
    defaultTimeZone: 'Asia/Bahrain',
    phonePlaceholder: '3600 1234',
    taxSuggestion: { defaultTaxName: 'VAT', taxIdLabel: 'Tax Account Number', taxIdPlaceholder: '200012345600002' },
    addressFormat: STANDARD_ADDRESS({
      cityPlaceholder: 'Manama',
      regionLabel: 'Governorate',
      regionPlaceholder: 'Capital Governorate',
      showPostalCode: false,
      postalLabel: 'Postal code (optional)',
      postalPlaceholder: '317',
    }),
  },
  {
    code: 'BR',
    name: 'Brazil',
    dialCode: '+55',
    defaultCurrency: 'BRL',
    defaultTimeZone: 'America/Sao_Paulo',
    phonePlaceholder: '11 91234 5678',
    taxSuggestion: { defaultTaxName: 'ICMS / ISS', taxIdLabel: 'CNPJ', taxIdPlaceholder: '12.345.678/0001-95' },
    addressFormat: STANDARD_ADDRESS({
      cityPlaceholder: 'São Paulo',
      regionLabel: 'State',
      regionPlaceholder: 'SP',
      postalLabel: 'CEP',
      postalPlaceholder: '01310-100',
      postalPattern: /^\d{5}-?\d{3}$/,
      postalFormatHint: 'CEP format 00000-000',
    }),
  },
  {
    code: 'CA',
    name: 'Canada',
    dialCode: '+1',
    defaultCurrency: 'CAD',
    defaultTimeZone: 'America/Toronto',
    phonePlaceholder: '416 555 0199',
    taxSuggestion: { defaultTaxName: 'GST / HST', taxIdLabel: 'Business Number (BN)', taxIdPlaceholder: '123456789RT0001' },
    addressFormat: STANDARD_ADDRESS({
      addressLinePlaceholder: '100 Queen Street West',
      cityPlaceholder: 'Toronto',
      regionLabel: 'Province / Territory',
      regionPlaceholder: 'ON',
      postalLabel: 'Postal code',
      postalPlaceholder: 'M5H 2N2',
      postalPattern: /^[A-Za-z]\d[A-Za-z][ -]?\d[A-Za-z]\d$/,
      postalFormatHint: 'Format A1A 1A1',
    }),
  },
  {
    code: 'CH',
    name: 'Switzerland',
    dialCode: '+41',
    defaultCurrency: 'CHF',
    defaultTimeZone: 'Europe/Zurich',
    phonePlaceholder: '79 123 45 67',
    taxSuggestion: { defaultTaxName: 'VAT / MwSt', taxIdLabel: 'UID / VAT Number', taxIdPlaceholder: 'CHE-123.456.789 MWST' },
    addressFormat: STANDARD_ADDRESS({
      cityPlaceholder: 'Zurich',
      regionLabel: 'Canton',
      regionPlaceholder: 'ZH',
      postalPlaceholder: '8001',
      postalPattern: /^\d{4}$/,
      postalFormatHint: '4-digit postal code',
    }),
  },
  {
    code: 'CL',
    name: 'Chile',
    dialCode: '+56',
    defaultCurrency: 'CLP',
    defaultTimeZone: 'America/Santiago',
    phonePlaceholder: '9 8765 4321',
    taxSuggestion: { defaultTaxName: 'IVA', taxIdLabel: 'RUT', taxIdPlaceholder: '76.123.456-7' },
    addressFormat: STANDARD_ADDRESS({
      cityPlaceholder: 'Santiago',
      regionLabel: 'Region',
      regionPlaceholder: 'Metropolitana',
      postalPlaceholder: '8320000',
    }),
  },
  {
    code: 'CN',
    name: 'China',
    dialCode: '+86',
    defaultCurrency: 'CNY',
    defaultTimeZone: 'Asia/Shanghai',
    phonePlaceholder: '138 0013 8000',
    taxSuggestion: { defaultTaxName: 'VAT', taxIdLabel: 'Taxpayer ID (USCC)', taxIdPlaceholder: '91110000000000000X' },
    addressFormat: STANDARD_ADDRESS({
      cityPlaceholder: 'Shanghai',
      regionLabel: 'Province / Municipality',
      regionPlaceholder: 'Shanghai',
      postalPlaceholder: '200000',
      postalPattern: /^\d{6}$/,
      postalFormatHint: '6-digit postal code',
    }),
  },
  {
    code: 'CO',
    name: 'Colombia',
    dialCode: '+57',
    defaultCurrency: 'COP',
    defaultTimeZone: 'America/Bogota',
    phonePlaceholder: '310 123 4567',
    taxSuggestion: { defaultTaxName: 'IVA', taxIdLabel: 'NIT', taxIdPlaceholder: '900123456-1' },
    addressFormat: STANDARD_ADDRESS({
      cityPlaceholder: 'Bogotá',
      regionLabel: 'Department',
      regionPlaceholder: 'Cundinamarca',
      postalPlaceholder: '110111',
    }),
  },
  {
    code: 'DE',
    name: 'Germany',
    dialCode: '+49',
    defaultCurrency: 'EUR',
    defaultTimeZone: 'Europe/Berlin',
    phonePlaceholder: '151 23456789',
    taxSuggestion: { defaultTaxName: 'MwSt', taxIdLabel: 'USt-IdNr.', taxIdPlaceholder: 'DE123456789' },
    addressFormat: STANDARD_ADDRESS({
      addressLinePlaceholder: 'Friedrichstraße 100',
      cityPlaceholder: 'Berlin',
      showRegion: false,
      regionLabel: 'State (optional)',
      postalLabel: 'Postal code (PLZ)',
      postalPlaceholder: '10117',
      postalPattern: /^\d{5}$/,
      postalFormatHint: '5-digit PLZ',
    }),
  },
  {
    code: 'DK',
    name: 'Denmark',
    dialCode: '+45',
    defaultCurrency: 'DKK',
    defaultTimeZone: 'Europe/Copenhagen',
    phonePlaceholder: '20 12 34 56',
    taxSuggestion: { defaultTaxName: 'VAT / Moms', taxIdLabel: 'CVR Number', taxIdPlaceholder: 'DK12345678' },
    addressFormat: STANDARD_ADDRESS({
      cityPlaceholder: 'Copenhagen',
      showRegion: false,
      postalPlaceholder: '1050',
      postalPattern: /^\d{4}$/,
      postalFormatHint: '4-digit postal code',
    }),
  },
  {
    code: 'EG',
    name: 'Egypt',
    dialCode: '+20',
    defaultCurrency: 'EGP',
    defaultTimeZone: 'Africa/Cairo',
    phonePlaceholder: '10 1234 5678',
    taxSuggestion: { defaultTaxName: 'VAT', taxIdLabel: 'Tax Registration Number', taxIdPlaceholder: '123-456-789' },
    addressFormat: STANDARD_ADDRESS({
      cityPlaceholder: 'Cairo',
      regionLabel: 'Governorate',
      regionPlaceholder: 'Cairo',
      postalPlaceholder: '11511',
    }),
  },
  {
    code: 'ES',
    name: 'Spain',
    dialCode: '+34',
    defaultCurrency: 'EUR',
    defaultTimeZone: 'Europe/Madrid',
    phonePlaceholder: '612 345 678',
    taxSuggestion: { defaultTaxName: 'IVA', taxIdLabel: 'NIF / CIF', taxIdPlaceholder: 'ESB12345678' },
    addressFormat: STANDARD_ADDRESS({
      cityPlaceholder: 'Madrid',
      regionLabel: 'Province',
      regionPlaceholder: 'Madrid',
      postalPlaceholder: '28001',
      postalPattern: /^\d{5}$/,
      postalFormatHint: '5-digit postal code',
    }),
  },
  {
    code: 'FR',
    name: 'France',
    dialCode: '+33',
    defaultCurrency: 'EUR',
    defaultTimeZone: 'Europe/Paris',
    phonePlaceholder: '6 12 34 56 78',
    taxSuggestion: { defaultTaxName: 'TVA', taxIdLabel: 'TVA Number', taxIdPlaceholder: 'FR12345678901' },
    addressFormat: STANDARD_ADDRESS({
      addressLinePlaceholder: '10 Rue de Rivoli',
      cityPlaceholder: 'Paris',
      showRegion: false,
      postalLabel: 'Postal code',
      postalPlaceholder: '75001',
      postalPattern: /^\d{5}$/,
      postalFormatHint: '5-digit postal code',
    }),
  },
  {
    code: 'GB',
    name: 'United Kingdom',
    dialCode: '+44',
    defaultCurrency: 'GBP',
    defaultTimeZone: 'Europe/London',
    phonePlaceholder: '20 7946 0958',
    taxSuggestion: { defaultTaxName: 'VAT', taxIdLabel: 'VAT Registration Number', taxIdPlaceholder: 'GB123456789' },
    addressFormat: STANDARD_ADDRESS({
      addressLinePlaceholder: '14 Soho Square',
      cityLabel: 'Town / City',
      cityPlaceholder: 'London',
      showRegion: false,
      regionLabel: 'County (optional)',
      regionPlaceholder: 'Greater London',
      postalLabel: 'Postcode',
      postalPlaceholder: 'W1D 3QL',
      postalPattern: /^[A-Za-z]{1,2}\d[A-Za-z\d]?\s*\d[A-Za-z]{2}$/,
      postalFormatHint: 'UK postcode e.g. W1D 3QL',
    }),
  },
  {
    code: 'GH',
    name: 'Ghana',
    dialCode: '+233',
    defaultCurrency: 'GHS',
    defaultTimeZone: 'Africa/Accra',
    phonePlaceholder: '24 123 4567',
    taxSuggestion: { defaultTaxName: 'VAT', taxIdLabel: 'TIN / Ghana Card', taxIdPlaceholder: 'C0001234567' },
    addressFormat: STANDARD_ADDRESS({
      cityPlaceholder: 'Accra',
      regionLabel: 'Region',
      regionPlaceholder: 'Greater Accra',
      showPostalCode: false,
      postalLabel: 'Digital address (optional)',
      postalPlaceholder: 'GA-123-4567',
    }),
  },
  {
    code: 'HK',
    name: 'Hong Kong',
    dialCode: '+852',
    defaultCurrency: 'HKD',
    defaultTimeZone: 'Asia/Hong_Kong',
    phonePlaceholder: '5123 4567',
    taxSuggestion: { defaultTaxName: 'Tax', taxIdLabel: 'Business Registration No.', taxIdPlaceholder: '12345678' },
    addressFormat: STANDARD_ADDRESS({
      addressLinePlaceholder: '88 Queensway, Admiralty',
      cityLabel: 'District / Area',
      cityPlaceholder: 'Central',
      showRegion: false,
      showPostalCode: false,
    }),
  },
  {
    code: 'ID',
    name: 'Indonesia',
    dialCode: '+62',
    defaultCurrency: 'IDR',
    defaultTimeZone: 'Asia/Jakarta',
    phonePlaceholder: '812 3456 7890',
    taxSuggestion: { defaultTaxName: 'PB1 / PPN', taxIdLabel: 'NPWP', taxIdPlaceholder: '01.234.567.8-901.000' },
    addressFormat: STANDARD_ADDRESS({
      cityPlaceholder: 'Jakarta',
      regionLabel: 'Province',
      regionPlaceholder: 'DKI Jakarta',
      postalPlaceholder: '10110',
      postalPattern: /^\d{5}$/,
      postalFormatHint: '5-digit postal code',
    }),
  },
  {
    code: 'IE',
    name: 'Ireland',
    dialCode: '+353',
    defaultCurrency: 'EUR',
    defaultTimeZone: 'Europe/Dublin',
    phonePlaceholder: '87 123 4567',
    taxSuggestion: { defaultTaxName: 'VAT', taxIdLabel: 'VAT Number', taxIdPlaceholder: 'IE1234567T' },
    addressFormat: STANDARD_ADDRESS({
      cityPlaceholder: 'Dublin',
      regionLabel: 'County',
      regionPlaceholder: 'Dublin',
      postalLabel: 'Eircode',
      postalPlaceholder: 'D02 X285',
      postalPattern: /^[A-Za-z0-9]{3}\s?[A-Za-z0-9]{4}$/,
      postalFormatHint: '7-character Eircode',
    }),
  },
  {
    code: 'IL',
    name: 'Israel',
    dialCode: '+972',
    defaultCurrency: 'ILS',
    defaultTimeZone: 'Asia/Jerusalem',
    phonePlaceholder: '50 123 4567',
    taxSuggestion: { defaultTaxName: 'VAT', taxIdLabel: 'VAT / Business ID', taxIdPlaceholder: '512345678' },
    addressFormat: STANDARD_ADDRESS({
      cityPlaceholder: 'Tel Aviv',
      showRegion: false,
      postalPlaceholder: '6100001',
    }),
  },
  {
    code: 'IN',
    name: 'India',
    dialCode: '+91',
    defaultCurrency: 'INR',
    defaultTimeZone: 'Asia/Kolkata',
    phonePlaceholder: '98765 43210',
    taxSuggestion: { defaultTaxName: 'GST', taxIdLabel: 'GSTIN (15 characters)', taxIdPlaceholder: '36ABCDE1234F1Z5' },
    addressFormat: STANDARD_ADDRESS({
      addressLinePlaceholder: '12 Jubilee Hills Road',
      cityPlaceholder: 'Hyderabad',
      regionLabel: 'State / Union Territory',
      regionPlaceholder: 'Telangana',
      postalLabel: 'PIN code',
      postalPlaceholder: '500034',
      postalPattern: /^\d{6}$/,
      postalFormatHint: '6-digit PIN code',
    }),
  },
  {
    code: 'IT',
    name: 'Italy',
    dialCode: '+39',
    defaultCurrency: 'EUR',
    defaultTimeZone: 'Europe/Rome',
    phonePlaceholder: '320 123 4567',
    taxSuggestion: { defaultTaxName: 'IVA', taxIdLabel: 'Partita IVA', taxIdPlaceholder: 'IT12345678901' },
    addressFormat: STANDARD_ADDRESS({
      cityPlaceholder: 'Rome',
      regionLabel: 'Province',
      regionPlaceholder: 'RM',
      postalLabel: 'CAP',
      postalPlaceholder: '00184',
      postalPattern: /^\d{5}$/,
      postalFormatHint: '5-digit CAP',
    }),
  },
  {
    code: 'JP',
    name: 'Japan',
    dialCode: '+81',
    defaultCurrency: 'JPY',
    defaultTimeZone: 'Asia/Tokyo',
    phonePlaceholder: '90 1234 5678',
    taxSuggestion: { defaultTaxName: 'Consumption Tax', taxIdLabel: 'Invoice Registration No.', taxIdPlaceholder: 'T1234567890123' },
    addressFormat: STANDARD_ADDRESS({
      addressLinePlaceholder: '1-1-1 Shibuya, Shibuya-ku',
      cityLabel: 'City / Ward',
      cityPlaceholder: 'Shibuya-ku',
      regionLabel: 'Prefecture',
      regionPlaceholder: 'Tokyo',
      postalLabel: 'Postal code',
      postalPlaceholder: '150-0002',
      postalPattern: /^\d{3}-?\d{4}$/,
      postalFormatHint: 'Format 150-0002',
    }),
  },
  {
    code: 'KE',
    name: 'Kenya',
    dialCode: '+254',
    defaultCurrency: 'KES',
    defaultTimeZone: 'Africa/Nairobi',
    phonePlaceholder: '712 345678',
    taxSuggestion: { defaultTaxName: 'VAT', taxIdLabel: 'KRA PIN', taxIdPlaceholder: 'P051234567A' },
    addressFormat: STANDARD_ADDRESS({
      cityPlaceholder: 'Nairobi',
      regionLabel: 'County',
      regionPlaceholder: 'Nairobi',
      postalLabel: 'Postal code (optional)',
      postalPlaceholder: '00100',
    }),
  },
  {
    code: 'KR',
    name: 'South Korea',
    dialCode: '+82',
    defaultCurrency: 'KRW',
    defaultTimeZone: 'Asia/Seoul',
    phonePlaceholder: '10 1234 5678',
    taxSuggestion: { defaultTaxName: 'VAT', taxIdLabel: 'Business Registration No.', taxIdPlaceholder: '123-45-67890' },
    addressFormat: STANDARD_ADDRESS({
      cityPlaceholder: 'Seoul',
      regionLabel: 'Province / City',
      regionPlaceholder: 'Seoul',
      postalPlaceholder: '04524',
      postalPattern: /^\d{5}$/,
      postalFormatHint: '5-digit postal code',
    }),
  },
  {
    code: 'KW',
    name: 'Kuwait',
    dialCode: '+965',
    defaultCurrency: 'KWD',
    defaultTimeZone: 'Asia/Kuwait',
    phonePlaceholder: '5000 1234',
    taxSuggestion: { defaultTaxName: 'Tax', taxIdLabel: 'Tax / License ID', taxIdPlaceholder: '12345678' },
    addressFormat: STANDARD_ADDRESS({
      cityPlaceholder: 'Kuwait City',
      regionLabel: 'Governorate',
      regionPlaceholder: 'Al Asimah',
      showPostalCode: false,
      postalLabel: 'Postal code (optional)',
      postalPlaceholder: '13001',
    }),
  },
  {
    code: 'LK',
    name: 'Sri Lanka',
    dialCode: '+94',
    defaultCurrency: 'LKR',
    defaultTimeZone: 'Asia/Colombo',
    phonePlaceholder: '71 234 5678',
    taxSuggestion: { defaultTaxName: 'VAT', taxIdLabel: 'TIN / VAT Number', taxIdPlaceholder: '123456789-7000' },
    addressFormat: STANDARD_ADDRESS({
      cityPlaceholder: 'Colombo',
      regionLabel: 'Province',
      regionPlaceholder: 'Western',
      postalPlaceholder: '00100',
      postalPattern: /^\d{5}$/,
      postalFormatHint: '5-digit postal code',
    }),
  },
  {
    code: 'MA',
    name: 'Morocco',
    dialCode: '+212',
    defaultCurrency: 'MAD',
    defaultTimeZone: 'Africa/Casablanca',
    phonePlaceholder: '612 345678',
    taxSuggestion: { defaultTaxName: 'TVA', taxIdLabel: 'ICE', taxIdPlaceholder: '001234567000089' },
    addressFormat: STANDARD_ADDRESS({
      cityPlaceholder: 'Casablanca',
      regionLabel: 'Region',
      regionPlaceholder: 'Casablanca-Settat',
      postalPlaceholder: '20000',
      postalPattern: /^\d{5}$/,
      postalFormatHint: '5-digit postal code',
    }),
  },
  {
    code: 'MX',
    name: 'Mexico',
    dialCode: '+52',
    defaultCurrency: 'MXN',
    defaultTimeZone: 'America/Mexico_City',
    phonePlaceholder: '55 1234 5678',
    taxSuggestion: { defaultTaxName: 'IVA', taxIdLabel: 'RFC', taxIdPlaceholder: 'ABC010203XYZ' },
    addressFormat: STANDARD_ADDRESS({
      cityPlaceholder: 'Mexico City',
      regionLabel: 'State',
      regionPlaceholder: 'CDMX',
      postalLabel: 'Código Postal',
      postalPlaceholder: '06600',
      postalPattern: /^\d{5}$/,
      postalFormatHint: '5-digit postal code',
    }),
  },
  {
    code: 'MY',
    name: 'Malaysia',
    dialCode: '+60',
    defaultCurrency: 'MYR',
    defaultTimeZone: 'Asia/Kuala_Lumpur',
    phonePlaceholder: '12 345 6789',
    taxSuggestion: { defaultTaxName: 'SST', taxIdLabel: 'SST Registration No.', taxIdPlaceholder: 'W10-1234-56789012' },
    addressFormat: STANDARD_ADDRESS({
      cityPlaceholder: 'Kuala Lumpur',
      regionLabel: 'State / Federal Territory',
      regionPlaceholder: 'WP Kuala Lumpur',
      postalLabel: 'Postcode',
      postalPlaceholder: '50088',
      postalPattern: /^\d{5}$/,
      postalFormatHint: '5-digit postcode',
    }),
  },
  {
    code: 'NG',
    name: 'Nigeria',
    dialCode: '+234',
    defaultCurrency: 'NGN',
    defaultTimeZone: 'Africa/Lagos',
    phonePlaceholder: '803 123 4567',
    taxSuggestion: { defaultTaxName: 'VAT', taxIdLabel: 'TIN', taxIdPlaceholder: '12345678-0001' },
    addressFormat: STANDARD_ADDRESS({
      cityPlaceholder: 'Lagos',
      regionLabel: 'State',
      regionPlaceholder: 'Lagos',
      postalPlaceholder: '100001',
    }),
  },
  {
    code: 'NL',
    name: 'Netherlands',
    dialCode: '+31',
    defaultCurrency: 'EUR',
    defaultTimeZone: 'Europe/Amsterdam',
    phonePlaceholder: '6 12345678',
    taxSuggestion: { defaultTaxName: 'BTW', taxIdLabel: 'BTW-id / VAT Number', taxIdPlaceholder: 'NL123456789B01' },
    addressFormat: STANDARD_ADDRESS({
      cityPlaceholder: 'Amsterdam',
      showRegion: false,
      postalLabel: 'Postcode',
      postalPlaceholder: '1012 AB',
      postalPattern: /^\d{4}\s?[A-Za-z]{2}$/,
      postalFormatHint: 'Format 1012 AB',
    }),
  },
  {
    code: 'NO',
    name: 'Norway',
    dialCode: '+47',
    defaultCurrency: 'NOK',
    defaultTimeZone: 'Europe/Oslo',
    phonePlaceholder: '412 34 567',
    taxSuggestion: { defaultTaxName: 'MVA', taxIdLabel: 'Org. / MVA Number', taxIdPlaceholder: 'NO123456789MVA' },
    addressFormat: STANDARD_ADDRESS({
      cityPlaceholder: 'Oslo',
      showRegion: false,
      postalPlaceholder: '0150',
      postalPattern: /^\d{4}$/,
      postalFormatHint: '4-digit postal code',
    }),
  },
  {
    code: 'NP',
    name: 'Nepal',
    dialCode: '+977',
    defaultCurrency: 'NPR',
    defaultTimeZone: 'Asia/Kathmandu',
    phonePlaceholder: '984 1234567',
    taxSuggestion: { defaultTaxName: 'VAT', taxIdLabel: 'PAN / VAT Number', taxIdPlaceholder: '301234567' },
    addressFormat: STANDARD_ADDRESS({
      cityPlaceholder: 'Kathmandu',
      regionLabel: 'Province',
      regionPlaceholder: 'Bagmati',
      postalPlaceholder: '44600',
    }),
  },
  {
    code: 'NZ',
    name: 'New Zealand',
    dialCode: '+64',
    defaultCurrency: 'NZD',
    defaultTimeZone: 'Pacific/Auckland',
    phonePlaceholder: '21 123 4567',
    taxSuggestion: { defaultTaxName: 'GST', taxIdLabel: 'GST / IRD Number', taxIdPlaceholder: '123-456-789' },
    addressFormat: STANDARD_ADDRESS({
      cityPlaceholder: 'Auckland',
      showRegion: false,
      postalLabel: 'Postcode',
      postalPlaceholder: '1010',
      postalPattern: /^\d{4}$/,
      postalFormatHint: '4-digit postcode',
    }),
  },
  {
    code: 'OM',
    name: 'Oman',
    dialCode: '+968',
    defaultCurrency: 'OMR',
    defaultTimeZone: 'Asia/Muscat',
    phonePlaceholder: '9123 4567',
    taxSuggestion: { defaultTaxName: 'VAT', taxIdLabel: 'VATIN', taxIdPlaceholder: 'OM1100001234' },
    addressFormat: STANDARD_ADDRESS({
      cityPlaceholder: 'Muscat',
      regionLabel: 'Governorate',
      regionPlaceholder: 'Muscat',
      showPostalCode: false,
      postalLabel: 'Postal code (optional)',
      postalPlaceholder: '100',
    }),
  },
  {
    code: 'PH',
    name: 'Philippines',
    dialCode: '+63',
    defaultCurrency: 'PHP',
    defaultTimeZone: 'Asia/Manila',
    phonePlaceholder: '917 123 4567',
    taxSuggestion: { defaultTaxName: 'VAT', taxIdLabel: 'TIN', taxIdPlaceholder: '123-456-789-000' },
    addressFormat: STANDARD_ADDRESS({
      cityPlaceholder: 'Makati',
      regionLabel: 'Province / Region',
      regionPlaceholder: 'Metro Manila',
      postalLabel: 'ZIP code',
      postalPlaceholder: '1200',
      postalPattern: /^\d{4}$/,
      postalFormatHint: '4-digit ZIP code',
    }),
  },
  {
    code: 'PK',
    name: 'Pakistan',
    dialCode: '+92',
    defaultCurrency: 'PKR',
    defaultTimeZone: 'Asia/Karachi',
    phonePlaceholder: '300 1234567',
    taxSuggestion: { defaultTaxName: 'GST', taxIdLabel: 'NTN / STRN', taxIdPlaceholder: '1234567-8' },
    addressFormat: STANDARD_ADDRESS({
      cityPlaceholder: 'Karachi',
      regionLabel: 'Province',
      regionPlaceholder: 'Sindh',
      postalPlaceholder: '74000',
      postalPattern: /^\d{5}$/,
      postalFormatHint: '5-digit postal code',
    }),
  },
  {
    code: 'PL',
    name: 'Poland',
    dialCode: '+48',
    defaultCurrency: 'PLN',
    defaultTimeZone: 'Europe/Warsaw',
    phonePlaceholder: '501 234 567',
    taxSuggestion: { defaultTaxName: 'VAT', taxIdLabel: 'NIP', taxIdPlaceholder: 'PL1234567890' },
    addressFormat: STANDARD_ADDRESS({
      cityPlaceholder: 'Warsaw',
      showRegion: false,
      postalPlaceholder: '00-001',
      postalPattern: /^\d{2}-?\d{3}$/,
      postalFormatHint: 'Format 00-001',
    }),
  },
  {
    code: 'PT',
    name: 'Portugal',
    dialCode: '+351',
    defaultCurrency: 'EUR',
    defaultTimeZone: 'Europe/Lisbon',
    phonePlaceholder: '912 345 678',
    taxSuggestion: { defaultTaxName: 'IVA', taxIdLabel: 'NIF', taxIdPlaceholder: 'PT123456789' },
    addressFormat: STANDARD_ADDRESS({
      cityPlaceholder: 'Lisbon',
      showRegion: false,
      postalPlaceholder: '1100-001',
      postalPattern: /^\d{4}-\d{3}$/,
      postalFormatHint: 'Format 1100-001',
    }),
  },
  {
    code: 'QA',
    name: 'Qatar',
    dialCode: '+974',
    defaultCurrency: 'QAR',
    defaultTimeZone: 'Asia/Qatar',
    phonePlaceholder: '5512 3456',
    taxSuggestion: { defaultTaxName: 'Tax', taxIdLabel: 'Tax Card Number', taxIdPlaceholder: '1234567890' },
    addressFormat: STANDARD_ADDRESS({
      cityPlaceholder: 'Doha',
      regionLabel: 'Municipality',
      regionPlaceholder: 'Doha',
      showPostalCode: false,
      postalLabel: 'PO Box (optional)',
      postalPlaceholder: '12345',
    }),
  },
  {
    code: 'SA',
    name: 'Saudi Arabia',
    dialCode: '+966',
    defaultCurrency: 'SAR',
    defaultTimeZone: 'Asia/Riyadh',
    phonePlaceholder: '50 123 4567',
    taxSuggestion: { defaultTaxName: 'VAT', taxIdLabel: 'VAT Registration No.', taxIdPlaceholder: '300012345600003' },
    addressFormat: STANDARD_ADDRESS({
      cityPlaceholder: 'Riyadh',
      regionLabel: 'Province',
      regionPlaceholder: 'Riyadh',
      postalPlaceholder: '12211',
      postalPattern: /^\d{5}$/,
      postalFormatHint: '5-digit postal code',
    }),
  },
  {
    code: 'SE',
    name: 'Sweden',
    dialCode: '+46',
    defaultCurrency: 'SEK',
    defaultTimeZone: 'Europe/Stockholm',
    phonePlaceholder: '70 123 45 67',
    taxSuggestion: { defaultTaxName: 'Moms', taxIdLabel: 'Org. / VAT Number', taxIdPlaceholder: 'SE123456789001' },
    addressFormat: STANDARD_ADDRESS({
      cityPlaceholder: 'Stockholm',
      showRegion: false,
      postalPlaceholder: '111 22',
      postalPattern: /^\d{3}\s?\d{2}$/,
      postalFormatHint: 'Format 111 22',
    }),
  },
  {
    code: 'SG',
    name: 'Singapore',
    dialCode: '+65',
    defaultCurrency: 'SGD',
    defaultTimeZone: 'Asia/Singapore',
    phonePlaceholder: '8123 4567',
    taxSuggestion: { defaultTaxName: 'GST', taxIdLabel: 'UEN / GST Reg. No.', taxIdPlaceholder: '202012345A' },
    addressFormat: STANDARD_ADDRESS({
      addressLinePlaceholder: '10 Bayfront Avenue',
      cityLabel: 'City / District',
      cityPlaceholder: 'Singapore',
      showRegion: false,
      postalLabel: 'Postal code',
      postalPlaceholder: '018956',
      postalPattern: /^\d{6}$/,
      postalFormatHint: '6-digit postal code',
    }),
  },
  {
    code: 'TH',
    name: 'Thailand',
    dialCode: '+66',
    defaultCurrency: 'THB',
    defaultTimeZone: 'Asia/Bangkok',
    phonePlaceholder: '81 234 5678',
    taxSuggestion: { defaultTaxName: 'VAT', taxIdLabel: 'Tax ID (13 digits)', taxIdPlaceholder: '0105556123456' },
    addressFormat: STANDARD_ADDRESS({
      cityPlaceholder: 'Bangkok',
      regionLabel: 'Province',
      regionPlaceholder: 'Bangkok',
      postalPlaceholder: '10110',
      postalPattern: /^\d{5}$/,
      postalFormatHint: '5-digit postal code',
    }),
  },
  {
    code: 'TR',
    name: 'Türkiye',
    dialCode: '+90',
    defaultCurrency: 'TRY',
    defaultTimeZone: 'Europe/Istanbul',
    phonePlaceholder: '532 123 45 67',
    taxSuggestion: { defaultTaxName: 'KDV', taxIdLabel: 'VKN (Tax ID)', taxIdPlaceholder: '1234567890' },
    addressFormat: STANDARD_ADDRESS({
      cityPlaceholder: 'Istanbul',
      regionLabel: 'Province',
      regionPlaceholder: 'Istanbul',
      postalPlaceholder: '34000',
      postalPattern: /^\d{5}$/,
      postalFormatHint: '5-digit postal code',
    }),
  },
  {
    code: 'TW',
    name: 'Taiwan',
    dialCode: '+886',
    defaultCurrency: 'TWD',
    defaultTimeZone: 'Asia/Taipei',
    phonePlaceholder: '912 345 678',
    taxSuggestion: { defaultTaxName: 'VAT', taxIdLabel: 'Unified Business No.', taxIdPlaceholder: '12345678' },
    addressFormat: STANDARD_ADDRESS({
      cityPlaceholder: 'Taipei',
      regionLabel: 'County / City',
      regionPlaceholder: 'Taipei City',
      postalPlaceholder: '110',
    }),
  },
  {
    code: 'US',
    name: 'United States',
    dialCode: '+1',
    defaultCurrency: 'USD',
    defaultTimeZone: 'America/New_York',
    phonePlaceholder: '415 555 0199',
    taxSuggestion: { defaultTaxName: 'Sales Tax', taxIdLabel: 'EIN / Sales Tax ID', taxIdPlaceholder: '12-3456789' },
    addressFormat: STANDARD_ADDRESS({
      addressLinePlaceholder: '742 Market Street',
      cityPlaceholder: 'San Francisco',
      regionLabel: 'State',
      regionPlaceholder: 'CA',
      postalLabel: 'ZIP code',
      postalPlaceholder: '94103',
      postalPattern: /^\d{5}(-\d{4})?$/,
      postalFormatHint: 'ZIP format 94103 or 94103-1234',
    }),
  },
  {
    code: 'VN',
    name: 'Vietnam',
    dialCode: '+84',
    defaultCurrency: 'VND',
    defaultTimeZone: 'Asia/Ho_Chi_Minh',
    phonePlaceholder: '90 123 4567',
    taxSuggestion: { defaultTaxName: 'VAT', taxIdLabel: 'Tax Code (MST)', taxIdPlaceholder: '0312345678' },
    addressFormat: STANDARD_ADDRESS({
      cityPlaceholder: 'Ho Chi Minh City',
      regionLabel: 'Province / Municipality',
      regionPlaceholder: 'Ho Chi Minh',
      postalPlaceholder: '700000',
    }),
  },
  {
    code: 'ZA',
    name: 'South Africa',
    dialCode: '+27',
    defaultCurrency: 'ZAR',
    defaultTimeZone: 'Africa/Johannesburg',
    phonePlaceholder: '82 123 4567',
    taxSuggestion: { defaultTaxName: 'VAT', taxIdLabel: 'VAT Registration No.', taxIdPlaceholder: '4123456789' },
    addressFormat: STANDARD_ADDRESS({
      cityPlaceholder: 'Cape Town',
      regionLabel: 'Province',
      regionPlaceholder: 'Western Cape',
      postalPlaceholder: '8001',
      postalPattern: /^\d{4}$/,
      postalFormatHint: '4-digit postal code',
    }),
  },
] as const;

export const COUNTRY_BY_CODE: ReadonlyMap<string, CountryOption> = new Map(
  COUNTRIES.map((c) => [c.code, c]),
);

export const DIAL_CODE_OPTIONS: readonly { dialCode: string; label: string; countryCode: string }[] =
  COUNTRIES.map((c) => ({
    dialCode: c.dialCode,
    label: `${c.code} (${c.dialCode})`,
    countryCode: c.code,
  }));

export function getCountryByCode(code?: string | null): CountryOption | null {
  if (!code) return null;
  return COUNTRY_BY_CODE.get(code.trim().toUpperCase()) ?? null;
}

export function isSupportedCountryCode(code: string): boolean {
  return COUNTRY_BY_CODE.has(code.trim().toUpperCase());
}

const FALLBACK_TIME_ZONES: readonly string[] = [
  'UTC',
  'America/New_York',
  'America/Chicago',
  'America/Denver',
  'America/Los_Angeles',
  'America/Toronto',
  'America/Vancouver',
  'America/Mexico_City',
  'America/Sao_Paulo',
  'America/Argentina/Buenos_Aires',
  'America/Bogota',
  'America/Santiago',
  'Europe/London',
  'Europe/Dublin',
  'Europe/Paris',
  'Europe/Berlin',
  'Europe/Madrid',
  'Europe/Rome',
  'Europe/Amsterdam',
  'Europe/Brussels',
  'Europe/Zurich',
  'Europe/Vienna',
  'Europe/Stockholm',
  'Europe/Oslo',
  'Europe/Copenhagen',
  'Europe/Warsaw',
  'Europe/Lisbon',
  'Europe/Istanbul',
  'Africa/Cairo',
  'Africa/Casablanca',
  'Africa/Lagos',
  'Africa/Accra',
  'Africa/Nairobi',
  'Africa/Johannesburg',
  'Asia/Dubai',
  'Asia/Riyadh',
  'Asia/Qatar',
  'Asia/Kuwait',
  'Asia/Bahrain',
  'Asia/Muscat',
  'Asia/Jerusalem',
  'Asia/Karachi',
  'Asia/Kolkata',
  'Asia/Colombo',
  'Asia/Kathmandu',
  'Asia/Dhaka',
  'Asia/Bangkok',
  'Asia/Ho_Chi_Minh',
  'Asia/Jakarta',
  'Asia/Kuala_Lumpur',
  'Asia/Singapore',
  'Asia/Manila',
  'Asia/Hong_Kong',
  'Asia/Taipei',
  'Asia/Shanghai',
  'Asia/Seoul',
  'Asia/Tokyo',
  'Australia/Sydney',
  'Australia/Melbourne',
  'Australia/Perth',
  'Pacific/Auckland',
];

let cachedTimeZones: readonly string[] | null = null;

export function getSupportedTimeZones(): readonly string[] {
  if (cachedTimeZones) return cachedTimeZones;
  try {
    const supportedValuesOf = (
      Intl as unknown as { supportedValuesOf?: (key: string) => string[] }
    ).supportedValuesOf;
    if (typeof supportedValuesOf === 'function') {
      const zones = supportedValuesOf('timeZone');
      if (Array.isArray(zones) && zones.length > 0) {
        cachedTimeZones = zones.includes('UTC') ? zones : ['UTC', ...zones];
        return cachedTimeZones;
      }
    }
  } catch {
    // Fall back to curated IANA list when Intl.supportedValuesOf is unavailable.
  }
  cachedTimeZones = FALLBACK_TIME_ZONES;
  return cachedTimeZones;
}

export function isValidIanaTimeZone(tz: string): boolean {
  const candidate = tz.trim();
  if (!candidate || candidate.length > 64) return false;
  try {
    Intl.DateTimeFormat(undefined, { timeZone: candidate });
    return true;
  } catch {
    return false;
  }
}

export const E164_PHONE_REGEX = /^\+[1-9]\d{6,14}$/;

/**
 * Normalizes an international phone input into strict E.164 format (+<country><subscriber>).
 * Strips spaces, hyphens, parentheses, and dots. Converts leading "00" IDD prefix to "+".
 * When no "+" prefix is present, requires an explicit dialCode (e.g. "+44", "+1", "+971").
 * Returns null if the resulting number is not a valid E.164 number.
 */
export function normalizePhoneToE164(rawInput: string, dialCode?: string): string | null {
  const trimmed = rawInput.trim();
  if (!trimmed) return null;
  // Reject unexpected letters or symbols before stripping visual separators.
  if (!/^[+\d\s().-]+$/.test(trimmed)) return null;

  let compact = trimmed.replace(/[\s().-]/g, '');
  if (compact.startsWith('00')) {
    compact = `+${compact.slice(2)}`;
  }

  if (compact.startsWith('+')) {
    return E164_PHONE_REGEX.test(compact) ? compact : null;
  }

  if (!dialCode) return null;
  const cleanDial = dialCode.trim().replace(/[^\d+]/g, '');
  const normalizedDial = cleanDial.startsWith('+') ? cleanDial : `+${cleanDial}`;
  if (!/^\+[1-9]\d{0,3}$/.test(normalizedDial)) return null;

  // Strip a single national trunk leading zero when combining dial code + local input
  // (e.g. UK 020 7946 0958 -> +442079460958, UAE 050 123 4567 -> +971501234567).
  const subscriber = compact.startsWith('0') ? compact.slice(1) : compact;
  if (!/^\d{4,14}$/.test(subscriber)) return null;

  const combined = `${normalizedDial}${subscriber}`;
  return E164_PHONE_REGEX.test(combined) ? combined : null;
}

/**
 * Attempts to split a stored E.164 phone number into { dialCode, nationalNumber }
 * matching the preferred country first, then the longest matching dial code in COUNTRIES.
 */
export function splitE164Phone(
  e164: string,
  preferredCountryCode?: string | null,
): { dialCode: string; nationalNumber: string } {
  const cleaned = e164.trim();
  if (!cleaned.startsWith('+')) {
    const preferred = getCountryByCode(preferredCountryCode);
    return { dialCode: preferred?.dialCode ?? '', nationalNumber: cleaned };
  }
  const preferred = getCountryByCode(preferredCountryCode);
  if (preferred && cleaned.startsWith(preferred.dialCode)) {
    return {
      dialCode: preferred.dialCode,
      nationalNumber: cleaned.slice(preferred.dialCode.length),
    };
  }
  const sortedDialCodes = [...new Set(COUNTRIES.map((c) => c.dialCode))].sort(
    (a, b) => b.length - a.length,
  );
  for (const dc of sortedDialCodes) {
    if (cleaned.startsWith(dc)) {
      return { dialCode: dc, nationalNumber: cleaned.slice(dc.length) };
    }
  }
  return { dialCode: '', nationalNumber: cleaned };
}
