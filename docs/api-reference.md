# API reference summary

Interactive OpenAPI documentation is served at `/api/docs` when the server is running.

| Method | Path                                      | Access               | Purpose                                  |
| ------ | ----------------------------------------- | -------------------- | ---------------------------------------- |
| POST   | `/api/auth/register`                      | Public               | Create customer account                  |
| POST   | `/api/auth/login`                         | Public               | Login and receive JWT                    |
| GET    | `/api/venues`                             | Public               | List venues                              |
| GET    | `/api/venues/:venueId`                    | Public               | Venue and seat layout                    |
| POST   | `/api/venues`                             | Admin                | Create venue and physical seats          |
| GET    | `/api/events`                             | Public               | Search/paginate published events         |
| GET    | `/api/events/:eventId`                    | Public               | Event details                            |
| GET    | `/api/events/:eventId/seats`              | Public               | Event seat inventory                     |
| POST   | `/api/events`                             | Admin                | Publish event and create event inventory |
| POST   | `/api/bookings/holds`                     | Customer             | Hold 1–8 seats atomically                |
| GET    | `/api/bookings/mine`                      | Authenticated        | List own bookings                        |
| GET    | `/api/bookings/:bookingId`                | Owner/Admin          | Get booking and ticket codes             |
| POST   | `/api/bookings/:bookingId/payment-intent` | Owner                | Create or retrieve payment intent        |
| POST   | `/api/payments/mock/complete`             | Owner, dev/mock only | Simulate payment result                  |
| POST   | `/api/payments/webhook/stripe`            | Stripe signature     | Process Stripe payment webhook           |

All money values are integer minor units. For INR, `150000` represents ₹1,500.00. The backend derives prices from inventory records, not from client input.
