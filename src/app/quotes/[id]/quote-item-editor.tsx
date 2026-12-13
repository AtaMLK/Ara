'use client';
import {displayText} from '@/lib/ui/display-text';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { confirmCustomerQuoteItemPriceAction, selectCustomerQuoteOfferAction, updateCustomerQuoteItemQuantityAction } from '@/app/actions';
import { T, useI18n } from '@/components/language';
import { oneRelated } from '@/lib/data/relations';

type SupplierQuote = {
  availability: string | null; lead_time_text: string | null; incoterm: string | null;
  delivery_method: string | null; payment_terms: string | null;
  supplier_responses: { suppliers: { legal_name: string } | { legal_name: string }[] | null } | { suppliers: { legal_name: string } | { legal_name: string }[] | null }[] | null;
};

type Item = {
  id: string;
  description?:string|null;
  model?:string|null;
  delivery_text?:string|null;
  product_id: string | null;
  supplier_quote_id: string | null;
  quantity: number;
  unit_price: number | null;
  total: number | null;
  supplier_cost: number | null;
  supplier_currency: string | null;
  price_status: string;
  is_selected: boolean;
  exchange_rate_id: string | null;
  pricing_rule_id: string | null;
  price_calculation: Record<string, unknown>;
  supplier_products?: { product_name?: string | null; model_part_number?: string | null } | null;
  supplier_quotes?: SupplierQuote | null;
};

export function QuoteItemEditor({ item, currency, editable }: { item: Item; currency: string; editable: boolean }) {
  const router=useRouter();
  const { t } = useI18n();
  const [savedQuantity,setSavedQuantity]=useState(Number(item.quantity));
  const [savedPrice,setSavedPrice]=useState(item.unit_price);
  const [priceStatus,setPriceStatus]=useState(item.price_status);
  const [success,setSuccess]=useState('');
  const [price, setPrice] = useState(item.unit_price==null?'':String(item.unit_price));
  const [saving, setSaving] = useState<'quantity'|'price'|'offer'|null>(null);
  const [quantity, setQuantity] = useState(String(item.quantity));
  const [error, setError] = useState('');
  const [terms, setTerms] = useState(item.delivery_text ?? '');
  const [markupInput, setMarkupInput] = useState(String(item.price_calculation?.admin_markup_percent ?? item.price_calculation?.markup_percent ?? ''));
  const [appliedMarkup, setAppliedMarkup] = useState<number>();
  const supplierQuote = item.supplier_quotes;
  const supplier = oneRelated(oneRelated(supplierQuote?.supplier_responses)?.suppliers);
  const calc = item.price_calculation || {};
  const rate = item.supplier_currency === currency ? 1 : item.exchange_rate_id && Number(calc.exchange_rate) > 0 ? Number(calc.exchange_rate) : null;

  function applyMarkup() {
    const markup = Number(markupInput);
    if (!markupInput.trim() || !Number.isFinite(markup) || markup < 0 || rate == null || item.supplier_cost == null) {
      setError('Enter a markup and check the supplier cost and exchange rate.');
      return;
    }
    setPrice(String(Math.round(Number(item.supplier_cost) * rate * (1 + markup / 100) * 100) / 100));
    setAppliedMarkup(markup);
    setError('');
    setSuccess('');
  }

  async function selectOffer() {
    setSaving('offer');
    setError('');
    try {
      await selectCustomerQuoteOfferAction(item.id);
      router.refresh();
    } catch {
      setError('Could not select this supplier offer.');
    } finally {
      setSaving(null);
    }
  }

  async function confirmQuantity() {
    const value = Number(quantity);
    if (!Number.isFinite(value) || value <= 0) { setError('Enter a valid positive quantity.'); return; }
    setSaving('quantity'); setError('');setSuccess('');
    try {const result=await updateCustomerQuoteItemQuantityAction(item.id,value);setSavedQuantity(result.quantity);setQuantity(String(result.quantity));setPriceStatus(result.priceStatus);setSuccess('Quantity saved.');router.refresh();}
    catch(e){setError(e instanceof Error?e.message:'Could not save quantity.');}
    finally{setSaving(null);}
  }

  async function confirmPrice() {
    if(!price.trim()){setError('Enter a customer price.');return;}
    const value = Number(price);
    if (!Number.isFinite(value) || value < 0) {
      setError('Enter a valid non-negative price.');
      return;
    }
    setSaving('price');setSuccess('');
    setError('');
    try {
      await confirmCustomerQuoteItemPriceAction(item.id, value, { deliveryText: terms, markupPercent: appliedMarkup });
      setSavedPrice(value);setPriceStatus('admin_confirmed');setSuccess('Price saved.');router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save price.');

    } finally {setSaving(null);}
  }

  return (
    <article className="quote-item">
      <div className="quote-item-main">
        <div>
          <h3>{item.description || item.supplier_products?.product_name || item.model || item.supplier_products?.model_part_number || 'Quoted item'}</h3>
          <div className="muted">{item.model || item.supplier_products?.model_part_number}</div><div className="muted">Qty {savedQuantity}</div>
          {supplier && <div className="muted">{supplier.legal_name}</div>}
        </div>
        <div className="topbar-actions">
          <span className="badge"><T>{priceStatus === 'admin_confirmed' ? 'Admin confirmed' : 'To be confirmed'}</T></span>
          {item.is_selected && <span className="badge"><T>Selected offer</T></span>}
          {editable && !item.is_selected && typeof calc.source_ref === 'string' && <button type="button" className="secondary-button" disabled={saving !== null} onClick={selectOffer}><T>Use this offer</T></button>}
        </div>
      </div>

      <div className="quote-item-grid">
        <div><span className="field-label">Quantity</span><div className="price-edit"><input type="number" min="0.0001" step="1" aria-label="Quantity" value={quantity} disabled={!editable || saving!==null} onChange={(e) => {setQuantity(e.target.value);setSuccess('');}} /></div></div>
        <div><span className="field-label">Supplier cost</span><strong>{item.supplier_cost ?? '—'} {item.supplier_currency || ''}</strong></div>


        <div><span className="field-label"><T>Customer price</T></span><div className="price-edit"><input type="number" min="0" step="0.01" aria-label={t('Customer price')} value={price} disabled={!editable || saving!==null} onChange={(e) => {setPrice(e.target.value);setAppliedMarkup(undefined);setSuccess('');}} /><span>{currency}</span></div></div>
        <div><span className="field-label">Line total</span><strong>{savedPrice==null?'To be confirmed':(savedQuantity * Number(savedPrice)).toFixed(2)} {currency}</strong></div>
      </div>

      {supplierQuote && <dl className="details">
        {supplierQuote.availability && <div><dt><T>Availability</T></dt><dd>{supplierQuote.availability}</dd></div>}
        {supplierQuote.lead_time_text && <div><dt><T>Supplier lead time</T></dt><dd>{supplierQuote.lead_time_text}</dd></div>}
        {(supplierQuote.incoterm || supplierQuote.delivery_method) && <div><dt><T>Supplier delivery terms</T></dt><dd>{[supplierQuote.incoterm, supplierQuote.delivery_method].filter(Boolean).join(' · ')}</dd></div>}
        {supplierQuote.payment_terms && <div><dt><T>Supplier payment terms</T></dt><dd>{supplierQuote.payment_terms}</dd></div>}
      </dl>}
      {editable && <div className="revision-form" style={{ display: 'grid', gap: '12px' }}>
        {rate != null && item.supplier_cost != null && <div className="topbar-actions">
          <label><T>Markup (%)</T><input type="number" min="0" step="any" value={markupInput} onChange={(event) => setMarkupInput(event.target.value)} /></label>
          <button type="button" className="secondary-button" disabled={saving !== null} onClick={applyMarkup}><T>Calculate selling price</T></button>
        </div>}
        <label><T>Delivery and shipping terms for the customer</T><textarea value={terms} maxLength={1200} onChange={(event) => setTerms(event.target.value)} /></label>
        {(supplierQuote?.lead_time_text || supplierQuote?.incoterm) && <button type="button" className="secondary-button" disabled={saving !== null}
          onClick={() => {
            setTerms([supplierQuote.lead_time_text, supplierQuote.incoterm].filter(Boolean).join('\n').slice(0, 1200));
            setSuccess('');
          }}><T>Use supplier lead time and shipping terms</T></button>}
      </div>}
      {!editable && item.delivery_text && <p style={{ whiteSpace: 'pre-wrap' }}>{item.delivery_text}</p>}
      {editable && (
        <div className="quote-item-actions">
          <button className="secondary-button" disabled={saving!==null} onClick={confirmQuantity}>{saving==='quantity'?'Saving…':'Save quantity'}</button>
          <button className="primary-button" disabled={saving!==null} onClick={confirmPrice}>{saving==='price' ? 'Saving…' : priceStatus==='admin_confirmed'?'Save & confirm price':'Confirm price'}</button>
          {success&&<span className="save-feedback" role="status">{success}</span>}
          {error && <span className="error-inline" role="alert">{displayText(error)}</span>}
        </div>
      )}
    </article>
  );
}
