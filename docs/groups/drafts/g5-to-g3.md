# Group 5 (Places) → Group 3 (Tickets and Billing)

> Draft. Reflects `../../adr/0013-integration-deployment.md`, the 2026-12-15 amendment to `../../adr/0011-jwt-validation-and-venue-manager-role.md`, and `../../grilling/2026-12-15-integration-and-demo.md`. Send now; the URL follows in a short message once Places is deployed.

Hi Group 3,

Two points, and one question:

### 1. A Places URL for Ticketing

We're deploying Places on EC2 this week, behind Caddy. Ticketing calls `GET /venues/{venueId}` with `X-Service-Name: tickets`, which our internal listener serves. So your `PLACES_URL` should point at our internal host. We'll send it as soon as it's up. That host admits only your EC2 address and G2's, and answers `403` to everyone else.

**Question:** is `13.53.98.231` an Elastic IP, or could it change if your instance stops and starts? If it can change, please tell us before it does, or Ticketing's calls to Places will get `403`.

### 2. Billing and our messages

We read `venue-charges.service.ts`. Billing's queues `g3.billing.BookingConfirmed` and `g3.billing.BookingCancelled` take the fields Places publishes on `places`:
- `bookingId`, `eventId`, `promoterId`, `lastDay` as `YYYY-MM-DD`, `amount` as a decimal string, and `replacesBookingId` when the Booking is a Rebooking;
- `bookingId` on cancellation.

Nothing to change on either side.

Our end-to-end scenario for the demo:
1. A Promoter books a Venue through G2.
2. `BookingConfirmed` reaches Billing, which creates the venue charge.
3. The Venue Manager cancels the Booking, and `BookingCancelled` reaches Billing.

If Billing does something on cancellation that we should show, tell us and we'll add it to the script.

Thanks!
Group 5 (Places)
