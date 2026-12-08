# Sonamonir Rannaghor · সোনামণির রান্নাঘর

**Status: Early prototype**

Sonamonir Rannaghor is a web app in development for a small meal service. The project starts with a simple meal bill calculator and aims to replace the repetitive parts of a spreadsheet-based meal register: recording who ate what, updating menu prices, and preparing monthly bills.

## What works today

- Enter a price and click **Add** to calculate a total. The current prototype adds the entered amount to a fixed sample base of ₹55, so entering ₹12 shows ₹67.
- Choose a dish from a Bengali-language dropdown. The selection is not yet connected to the price calculation.

## Roadmap

- [ ] **Menu management:** Add dishes and update their prices from a separate menu page.
- [ ] **Daily meal register:** Record the date, customer, dish, and price for each meal; show the daily total and allow corrections.
- [ ] **Monthly billing:** Calculate each customer’s bill, record payments, and show the remaining balance.

### Billing rule

Save the price with each meal entry when it is recorded. If a dish goes from ₹45 to ₹50 tomorrow, yesterday’s ₹45 entry should not change.

## Tech stack and local preview

The prototype uses **HTML and vanilla JavaScript**. No backend or build step is needed for the current calculator. Clone or download this repository, then open `index.html` in a browser to try the calculator. `menu.html` is currently a placeholder, with an Add button but no menu management logic yet.

## Test data

Use sample dishes, prices, and fictional customers in demos. Keep live meal records, payment details, and the original Google Sheet out of the repository.
