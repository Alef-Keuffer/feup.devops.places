# Group 5 (Places) → Group 2 (Promoters and Events)

> Draft. Reflects `../../adr/0013-integration-deployment.md`, the 2026-12-15 amendment to `../../adr/0011-jwt-validation-and-venue-manager-role.md`, and `../../grilling/2026-12-15-integration-and-demo.md`. Send now; the URL follows in a short message once Places is deployed.

Hi Group 2,

Three points, about your #68 and blocker B12:

### 1. A Places URL for your production (#68)

We're deploying Places on EC2 this week, behind Caddy, as you did. Your client calls `/bookings` and `/venues`, which only our internal listener serves. So you'll get two HTTPS hosts:

- **Public host:** what G4's Gateway calls (`/venues*`, Bearer token only).
- **Internal host:** what your `PLACES_API_URL` should point at. It serves `/venues*` and `/bookings*` and accepts `X-Service-Name: events`, as today.

The internal host admits only your EC2 address and G3's, and answers `403` to everyone else. We'll send both URLs as soon as they're up.

**Question:** is `51.21.190.127` an Elastic IP, or could it change if your instance stops and starts? If it can change, please tell us before it does, or your calls to Places will get `403`.

### 2. B12 is fixed on our side

Since our PR for issue #115, Places follows G4's broker rules:
- queues `g5.event-cancelled` and `g5.event-cancelled.dlq`;
- dead-letter exchange `g5.dlx`;
- a passive check of `events`, with no declare.

It declares only `places`, which we own. So [blocks/g5.yaml](https://github.com/FEUP-DevOps-26-27/Group-2/blob/main/deploy/integration/blocks/g5.yaml) can connect Places as `g5-places` rather than `dcn_admin`, and build our current `main` instead of `846031b`.

### 3. The end-to-end scenario

We'll run the same flow as your `scripts/demo.sh cancel-booking` against the deployed services:
1. A Venue Manager submits a Venue.
2. A Promoter creates an Event and books the Venue through `PUT /events/{id}/place`.
3. `BookingConfirmed` reaches G3 Billing.
4. The Venue Manager cancels the Booking.
5. `BookingCancelled` reaches you and G3, and your Event becomes `CANCELLED`.
6. Your `EventCancelled` comes back to us, and Places ignores it, because the Booking is already gone.

If you change any of those steps, please tell us.

Thanks!
Group 5 (Places)
