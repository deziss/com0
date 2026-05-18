# BUSINESS ASSOCIATE AGREEMENT

**This Business Associate Agreement** ("BAA" or "Agreement") is entered into as of **[DATE]** between:

**[COVERED ENTITY NAME]**, a [state/entity type] corporation ("Covered Entity"), and

**Com0 Technologies, Inc.**, a Delaware corporation ("Business Associate").

This BAA supplements and is incorporated into the Master Services Agreement or Terms of Service between the parties ("Underlying Agreement"). Capitalized terms not defined herein have the meanings given in HIPAA.

---

## 1. Definitions

**"HIPAA"** means the Health Insurance Portability and Accountability Act of 1996, the Health Information Technology for Economic and Clinical Health Act (HITECH), and their implementing regulations at 45 C.F.R. Parts 160 and 164.

**"PHI"** means Protected Health Information as defined by 45 C.F.R. § 160.103, limited to the PHI that Business Associate creates, receives, maintains, or transmits on behalf of Covered Entity.

**"ePHI"** means PHI that is created, received, maintained, or transmitted in electronic form.

**"Security Rule"** means the HIPAA Security Rule at 45 C.F.R. Part 164, Subpart C.

**"Breach"** has the meaning set forth in 45 C.F.R. § 164.402.

---

## 2. Obligations of Business Associate

### 2.1 Permitted Uses and Disclosures
Business Associate may use or disclose PHI only: (a) as necessary to perform the services described in the Underlying Agreement; (b) as required by law; or (c) as permitted or required by this BAA. Business Associate shall not use or disclose PHI in a manner that would violate the Privacy Rule if done by Covered Entity.

### 2.2 Safeguards
Business Associate shall implement administrative, physical, and technical safeguards that reasonably and appropriately protect the confidentiality, integrity, and availability of ePHI, consistent with the Security Rule, including:
- AES-256-GCM encryption at rest with per-tenant Data Encryption Keys
- TLS 1.3 in transit; mTLS on internal service calls
- PHI isolation in dedicated Postgres schemas for HIPAA-flagged tenants
- PHI excluded from application logs, analytics pipelines, and search indexes

### 2.3 Subcontractors
Business Associate shall ensure that any subcontractors that create, receive, maintain, or transmit PHI on behalf of Business Associate agree to the same restrictions and conditions as apply to Business Associate under this BAA. A current sub-processor list is available at [https://com0.dev/legal/sub-processors].

### 2.4 Breach Notification
Business Associate shall notify Covered Entity of a Breach of Unsecured PHI without unreasonable delay and in no case later than **60 calendar days** following discovery of the Breach, consistent with 45 C.F.R. § 164.410. Notification shall include, to the extent reasonably possible, the elements required by 45 C.F.R. § 164.410(c).

### 2.5 Individual Rights
Business Associate shall:
- Provide PHI to Covered Entity within **30 days** of a request to support individuals' right of access (45 C.F.R. § 164.524)
- Make PHI available for amendment as directed by Covered Entity
- Maintain an accounting of disclosures of PHI as required under 45 C.F.R. § 164.528
- Make its internal practices, books, and records available to HHS for compliance review

---

## 3. Obligations of Covered Entity

### 3.1 Notification
Covered Entity shall notify Business Associate of any restriction on the use or disclosure of PHI that Covered Entity has agreed to in accordance with 45 C.F.R. § 164.522 to the extent such restriction may affect Business Associate's use or disclosure of PHI.

### 3.2 Permissible Requests
Covered Entity shall not request Business Associate to use or disclose PHI in a manner that would not be permissible under the Privacy Rule if done by Covered Entity.

---

## 4. Term and Termination

### 4.1 Term
This BAA is effective on the date above and terminates upon the earlier of: (a) termination or expiration of the Underlying Agreement; or (b) written notice by either party.

### 4.2 Termination for Cause
Either party may terminate this BAA if the other party materially breaches any provision of this BAA and fails to cure such breach within **30 days** of written notice.

### 4.3 Effect of Termination
Upon termination, Business Associate shall return or destroy all PHI maintained by Business Associate. If return or destruction is infeasible, Business Associate shall extend the protections of this BAA for as long as it retains PHI.

---

## 5. Miscellaneous

### 5.1 Amendment
The parties agree to amend this BAA from time to time as necessary to comply with the requirements of HIPAA.

### 5.2 Interpretation
Any ambiguity in this BAA shall be resolved in a manner that permits Covered Entity to comply with HIPAA.

### 5.3 Entire Agreement
This BAA, together with the Underlying Agreement, constitutes the entire agreement between the parties regarding the subject matter hereof.

### 5.4 Governing Law
This BAA shall be governed by and construed in accordance with the laws of the State of Delaware.

---

## Signature

**COVERED ENTITY**

Signature: ___________________________
Name: _______________________________
Title: ________________________________
Date: ________________________________

**BUSINESS ASSOCIATE: Com0 Technologies, Inc.**

Signature: ___________________________
Name: _______________________________
Title: ________________________________
Date: ________________________________

---

*This template is provided for reference purposes only. Covered Entity should have qualified legal counsel review this BAA before execution. Com0 Technologies, Inc. assumes no liability for the legal sufficiency of this template for any specific Covered Entity's circumstances.*
