# Exact-problem match

Lani sends the caller's problem with the lookup. Partners whose approved profile lists that problem come first.

## Rules
1. Main problem (core) first, then "can also help", then partners with no profile yet.
2. A partner whose profile does not list the problem is left out. On an urgent call they may be offered as the closest fit.
3. A partner is left out when the caller's amount is under their minimum.
4. A partner who only does commercial loans is left out of a plain "mortgage broker" request.
5. Other Vendor Services is used only when no partner matched on a real service field, and one listed service must cover the whole request.
6. Test records stay last.

Sponsor tie-break is not built: Supabase has no sponsor field for partners.

## Order to switch it on (each step needs Chris's yes)
1. Merge this code. Rules 4 and 5 work at once. The rest waits for step 3.
2. Run the SQL below.
3. Add the three tool fields and the prompt line.

## SQL
```sql
alter table partner_situations add column if not exists min_amount numeric, add column if not exists min_note text;
update partner_situations set min_amount = 5000000,
  min_note = '$5 million for apartments, $10 million for other commercial property'
where ghl_vendor_resource_id = '6b11e0e90cb54f004cb54749' and situation_key = 'commercial_loan';
```

## New fields on find_resources (inside each need, vendors only)
- problem (string, enum = active keys in situation_library): "The caller's problem. Pick the closest one. Leave empty if none fits."
- urgent (boolean): "True only when waiting would cause harm or lose the deal."
- amount (string): "Loan or job size, only if the caller already said it, such as 800000."

## New prompt line (in "What to send")
"For a vendor, also send the problem that best fits what they told you, and the loan or job size if they said it. Never ask for the size just for the lookup. If a match comes back with a minimum, say it in a few words so they can tell if it fits."
