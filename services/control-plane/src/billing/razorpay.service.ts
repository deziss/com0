// Razorpay integration — INR-denominated subscription + usage billing.
//
// Plan §7 calls out Razorpay as the India-region merchant of record
// (reusing the meet-admin pattern we already operate). This module
// covers:
//
//   • Customer + subscription create (mirrors Stripe's surface in
//     billing.service.ts).
//   • Webhook signature verification (HMAC SHA256 against the body).
//   • Usage-record flush — Razorpay doesn't have a metered subscription
//     primitive like Stripe, so we issue ``invoices.create`` once per
//     billing cycle with the rolled-up line items.
//   • GST line items — every Indian invoice carries CGST + SGST or
//     IGST (depending on whether the buyer's GSTIN is in the same
//     state as our principal place of business).
//
// Razorpay credentials are environment-sourced (RAZORPAY_KEY_ID +
// RAZORPAY_KEY_SECRET); webhook secret per-tenant is stored in the
// tenants row so a compromised webhook signing key isn't a global event.

import { BadRequestException, Injectable } from '@nestjs/common';
import * as crypto from 'node:crypto';

interface RazorpaySubscription {
  id: string;
  status: 'created' | 'authenticated' | 'active' | 'pending' | 'halted' | 'cancelled' | 'completed' | 'expired';
  current_start: number;
  current_end: number;
  short_url: string;
}

interface InvoiceLine {
  name: string;
  amount_micros: number;  // in micros INR; converted to paise when invoicing
  quantity: number;
  hsn_code?: string;
}

@Injectable()
export class RazorpayService {
  private readonly keyId = process.env.RAZORPAY_KEY_ID ?? '';
  private readonly keySecret = process.env.RAZORPAY_KEY_SECRET ?? '';
  private readonly baseURL = 'https://api.razorpay.com/v1';
  private readonly principalState = (process.env.RAZORPAY_PRINCIPAL_STATE ?? 'KA').toUpperCase();

  // ---------------- customer + subscription -------------------------------

  async createCustomer(opts: {
    name: string;
    email: string;
    gstin?: string;
  }): Promise<{ id: string }> {
    const res = await this.post('/customers', {
      name: opts.name,
      email: opts.email,
      notes: { gstin: opts.gstin ?? '' },
    });
    return { id: res.id as string };
  }

  async createSubscription(opts: {
    planId: string;       // Razorpay plan id created in dashboard
    customerId: string;
    totalCount?: number;  // null/0 = until cancelled
  }): Promise<RazorpaySubscription> {
    const res = await this.post('/subscriptions', {
      plan_id: opts.planId,
      total_count: opts.totalCount ?? 12,
      customer_notify: 1,
    });
    return res as unknown as RazorpaySubscription;
  }

  async cancelSubscription(id: string): Promise<void> {
    await this.post(`/subscriptions/${id}/cancel`, { cancel_at_cycle_end: 1 });
  }

  // ---------------- invoice with GST ---------------------------------------

  /**
   * Build a Razorpay invoice payload with CGST+SGST (intra-state) or IGST
   * (inter-state) line items. Caller already has the resolved buyer GSTIN
   * and state code from the tenants row.
   *
   * Returns the parameters object suitable for ``POST /invoices`` —
   * callers can persist this on a Draft invoice row before posting to
   * Razorpay so a partial provider failure leaves an auditable trail.
   */
  buildGstInvoice(opts: {
    customerId: string;
    buyerGstin?: string;
    buyerState: string;          // 2-char state code, e.g. "KA"
    lines: InvoiceLine[];
    currency?: string;           // INR default
    description?: string;
    receipt?: string;
  }) {
    const currency = opts.currency ?? 'INR';
    const intraState = (opts.buyerState || '').toUpperCase() === this.principalState;

    // GST rate hard-coded at 18% — the meet-admin path uses the same value
    // for SaaS services in India (HSN 998314 — IT consulting). Different
    // HSN codes can override per-line below.
    const RATE_BPS = 1800;

    const lineItems = opts.lines.map((l) => {
      const subtotal = Math.round((l.amount_micros / 1_000_000) * 100) * l.quantity; // paise
      const gst = Math.round((subtotal * RATE_BPS) / 10_000);
      const half = Math.round(gst / 2);
      return {
        name: l.name,
        amount: subtotal,        // pre-tax amount, paise
        currency,
        quantity: l.quantity,
        hsn_code: l.hsn_code ?? '998314',
        tax_inclusive: false,
        tax_amount: gst,
        taxes: intraState
          ? [
              { name: 'CGST', rate: RATE_BPS / 2, amount: half },
              { name: 'SGST', rate: RATE_BPS / 2, amount: gst - half },
            ]
          : [{ name: 'IGST', rate: RATE_BPS, amount: gst }],
      };
    });

    return {
      type: 'invoice',
      customer_id: opts.customerId,
      currency,
      description: opts.description ?? 'Com0 usage',
      receipt: opts.receipt,
      line_items: lineItems,
      sms_notify: 1,
      email_notify: 1,
      notes: {
        buyer_gstin: opts.buyerGstin ?? '',
        buyer_state: opts.buyerState,
        place_of_supply: opts.buyerState,
        principal_state: this.principalState,
        intra_state: intraState ? '1' : '0',
      },
    };
  }

  async createInvoice(payload: ReturnType<RazorpayService['buildGstInvoice']>) {
    return (await this.post('/invoices', payload)) as { id: string; status: string; short_url: string };
  }

  // ---------------- webhook --------------------------------------------------

  /**
   * Razorpay signs the raw webhook body with HMAC-SHA256 using the
   * per-account webhook secret. Throw on mismatch — never log the
   * signature or the secret.
   */
  verifyWebhook(rawBody: Buffer | string, signatureHeader: string, secret: string): void {
    const expected = crypto
      .createHmac('sha256', secret)
      .update(typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8'))
      .digest('hex');
    if (!crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signatureHeader))) {
      throw new BadRequestException('razorpay webhook signature mismatch');
    }
  }

  // ---------------- HTTP helper ---------------------------------------------

  private async post(path: string, body: unknown): Promise<Record<string, unknown>> {
    if (!this.keyId || !this.keySecret) {
      throw new BadRequestException('Razorpay credentials not configured');
    }
    const res = await fetch(`${this.baseURL}${path}`, {
      method: 'POST',
      headers: {
        Authorization: 'Basic ' + Buffer.from(`${this.keyId}:${this.keySecret}`).toString('base64'),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) {
      throw new BadRequestException(`razorpay ${path} ${res.status}: ${text}`);
    }
    return JSON.parse(text) as Record<string, unknown>;
  }
}
