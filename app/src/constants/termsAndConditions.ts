export interface TermsSection {
  id: string;
  title: string;
  body: string;
}

export const TERMS_PREAMBLE =
  'Welcome to Tazki (KeralaGo). By creating an account or booking/providing a ride, you agree to these Terms & Conditions. Tazki operates strictly as a technology intermediary connecting riders with independent driver partners across Bike, Auto, Cab, Share Taxi, and Pink Ride services. You must be at least 18 years old, provide accurate details, follow safety laws (helmets/seatbelts), pay applicable fares and cancellation fees, and treat drivers and passengers with respect.';

export const TERMS_SECTIONS: TermsSection[] = [
  {
    id: 'nature-of-platform',
    title: '1. Nature of Platform (Technology Intermediary)',
    body:
      'Tazki (KeralaGo) provides a digital technology platform and marketplace that connects passengers ("Users") with independent third-party transportation providers ("Driver Partners" / "Captains"). Tazki is not a transportation carrier, taxi operator, or logistics company, and does not own vehicles or employ drivers. The direct contract for transportation services exists solely between the User and the independent Driver Partner.',
  },
  {
    id: 'eligibility-account',
    title: '2. Eligibility, Account Security & Single-Account Policy',
    body:
      'You must be at least 18 years of age and legally capable of entering into a binding contract under Indian law to register. You agree to provide true, accurate, and current details (name, email, mobile number, and KYC documents for drivers), keep your account strictly for personal non-commercial use, and maintain confidentiality of your OTPs and Ride PIN. Creating duplicate or multiple accounts on the same device to abuse referrals, coupons, or bans is prohibited and may result in immediate suspension.',
  },
  {
    id: 'user-conduct',
    title: '3. User Conduct, Safety Laws & Vehicle Care',
    body:
      'Users and Driver Partners must treat each other with civility and respect. Unlawful, abusive, threatening, harassing, or violent behavior is strictly forbidden. On Bike Taxis, riders are legally required to wear a properly fastened helmet and sit safely; in Autos and Cabs, passengers must follow seatbelt and traffic safety regulations. Users are financially liable for any intentional or negligent damage caused to a vehicle during a trip.',
  },
  {
    id: 'prohibited-goods',
    title: '4. Prohibited Items & Hazardous Goods',
    body:
      'You must not carry illegal substances, weapons, explosives, flammable fuels, hazardous chemicals, or restricted contraband in any vehicle booked through Tazki. Driver Partners reserve the right to refuse or terminate a ride immediately if prohibited items are suspected.',
  },
  {
    id: 'booking-pin-pink',
    title: '5. Ride Booking, Live GPS Tracking, Ride PIN & Pink Ride',
    body:
      'Ride requests expire automatically if unaccepted after 10 minutes. Upon driver acceptance, a 4-digit Ride PIN is required to start the trip and verify the correct passenger. Pink Ride (Women-Only) is strictly restricted to verified female passengers and female driver partners; misrepresenting gender to access Pink Ride results in immediate account suspension.',
  },
  {
    id: 'fares-cancellations',
    title: '6. Fares, Tolls, Payments & Cancellation Policy',
    body:
      'You agree to pay the full trip fare displayed in the app upon ride completion, along with any legitimate route tolls, state taxes, or parking fees. Payments may be settled in Cash (or supported digital methods when enabled). Cancelling a ride after the free grace period, after the driver has arrived at pickup, or due to a rider no-show may incur a cancellation fee, which is added as arrears and must be settled before or with subsequent rides.',
  },
  {
    id: 'driver-obligations',
    title: '7. Driver Partner (Captain) Obligations & KYC',
    body:
      'Driver Partners operate as independent contractors and must maintain valid Driving Licenses, Vehicle Registration Certificates (RC), Aadhaar/identity verification, active insurance, pollution certificates, and roadworthy vehicles matching their registered service tier. Drivers must follow traffic laws, avoid discriminatory cancellations, and keep live GPS telemetry accurate while online.',
  },
  {
    id: 'ip-integrity',
    title: '8. Intellectual Property & Platform Integrity',
    body:
      'All app software, UI designs, trademarks, logos, and routing/telemetry systems belong to Tazki (KeralaGo). Reverse engineering, automated scraping, API tampering, GPS spoofing, or interfering with platform availability is strictly prohibited.',
  },
  {
    id: 'liability-indemnity',
    title: '9. Disclaimers ("As Is"), Limitation of Liability & Indemnity',
    body:
      'Tazki services are provided on an "as is" and "as available" basis without warranties of uninterrupted availability, exact arrival times, or service quality. To the maximum extent permitted by Indian law, Tazki disclaims liability for indirect, incidental, or consequential damages, delays, accidents, or third-party acts/omissions of independent Driver Partners or Users. You agree to indemnify Tazki against claims arising from your breach of these Terms or violation of law.',
  },
  {
    id: 'termination-privacy',
    title: '10. Suspension, Termination & Privacy / Location Data',
    body:
      'Tazki may suspend or terminate accounts immediately for policy violations, fraud, safety complaints, or unpaid arrears. You may delete your account anytime in-app via Profile → Delete Account. By using Tazki, you consent to collection of GPS location, trip logs, profile photos, KYC documents, and push notification tokens strictly for ride matching, safety/SOS, and payouts.',
  },
  {
    id: 'governing-law',
    title: '11. Governing Law & Dispute Resolution',
    body:
      'These Terms & Conditions are governed by the laws of India, with courts in Kerala having jurisdiction. Any unresolved dispute arising out of or relating to these Terms or your use of Tazki shall be resolved through binding arbitration in accordance with the Arbitration and Conciliation Act, 1996, in English, seated in Ernakulam, Kerala.',
  },
];
