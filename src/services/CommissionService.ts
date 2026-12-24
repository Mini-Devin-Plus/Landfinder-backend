const PROTECTION_FEE_RATE = 0.0085;
const BUYER_COMMISSION_RATE = 0.015;
const SELLER_COMMISSION_RATE = 0.03;
const STANDARD_BUYER_RATE = 0.01;
const STANDARD_SELLER_RATE = 0.02;
const VAT_RATE = 0.075;

export interface FundProtectionFees {
  propertyAmount: number;
  protectionFee: number;
  vatOnProtection: number;
  buyerCommission: number;
  vatOnBuyerComm: number;
  sellerCommission: number;
  vatOnSellerComm: number;
  totalBuyerPays: number;       // what buyer pays upfront
  sellerReceives: number;       // what seller gets on completion
  landfinderUpfront: number;    // our cut at payment time
  landfinderOnComplete: number; // our cut on completion
}

export interface StandardFees {
  propertyAmount: number;
  buyerCommission: number;
  vatOnBuyerComm: number;
  sellerCommission: number;
  vatOnSellerComm: number;
  totalBuyerPays: number;
  sellerReceives: number;
  landfinderOnComplete: number;
}

export function calculateFundProtectionFees(amount: number): FundProtectionFees {
  const protectionFee = Math.round(amount * PROTECTION_FEE_RATE);
  const vatOnProtection = Math.round(protectionFee * VAT_RATE);
  const buyerCommission = Math.round(amount * BUYER_COMMISSION_RATE);
  const vatOnBuyerComm = Math.round(buyerCommission * VAT_RATE);
  const sellerCommission = Math.round(amount * SELLER_COMMISSION_RATE);
  const vatOnSellerComm = Math.round(sellerCommission * VAT_RATE);

  return {
    propertyAmount: amount,
    protectionFee,
    vatOnProtection,
    buyerCommission,
    vatOnBuyerComm,
    sellerCommission,
    vatOnSellerComm,
    totalBuyerPays: amount + protectionFee + vatOnProtection,
    sellerReceives: amount - sellerCommission - vatOnSellerComm,
    landfinderUpfront: protectionFee + vatOnProtection,
    landfinderOnComplete: buyerCommission + vatOnBuyerComm + sellerCommission + vatOnSellerComm,
  };
}

export function calculateStandardFees(amount: number): StandardFees {
  const buyerCommission = Math.round(amount * STANDARD_BUYER_RATE);
  const vatOnBuyerComm = Math.round(buyerCommission * VAT_RATE);
  const sellerCommission = Math.round(amount * STANDARD_SELLER_RATE);
  const vatOnSellerComm = Math.round(sellerCommission * VAT_RATE);

  return {
    propertyAmount: amount,
    buyerCommission,
    vatOnBuyerComm,
    sellerCommission,
    vatOnSellerComm,
    totalBuyerPays: amount + buyerCommission + vatOnBuyerComm,
    sellerReceives: amount - sellerCommission - vatOnSellerComm,
    landfinderOnComplete: buyerCommission + vatOnBuyerComm + sellerCommission + vatOnSellerComm,
  };
}
