// Starter templates for private construction work within about 30 miles of Costa Mesa, CA.
// Plain text. The signature, mailing address and unsubscribe link are added when a message is built.
// To change the starter set: edit this file, run `node scripts/build-campaign-templates.mjs`, and commit both files.
// Keys are permanent. Templates already in a database are never overwritten, so admin edits stay.
const group=(category,prefix,items)=>items.map(([name,subject,body],index)=>({key:prefix+'-'+String(index+1).padStart(2,'0'),category,name,subject,body}));

export const templateSeed=[
...group('General contractor introductions','gc',[
['Who handles demo bids','Demolition bids at {{company|your company}}',`Hi {{first_name}},

I'm with A2Z Construction Services. We do interior and selective demolition for general contractors around Costa Mesa.

Who at {{company}} collects demolition numbers when a job goes out to bid? I'd like to send our contact details to the right person.`],
['Short introduction','Demolition sub near Costa Mesa',`Hi {{first_name}},

A2Z Construction Services handles demolition on private jobs in and around Costa Mesa: commercial interiors, strip-outs, and residential remodels.

If {{company}} keeps a list of subs to call for demo pricing, could you add us to it?`],
['One scope, one number','Demo pricing for your next private job',`Hi {{first_name}},

When a remodel needs walls, ceilings, and flooring out before your trades start, that's the work we do. A2Z covers private commercial and residential jobs within about 30 miles of Costa Mesa.

Do you have a set of plans we could price?`],
['Second demo number','A second demolition number for {{company|your bids}}',`Hi {{first_name}},

You may already have a demolition sub you like. If you ever need a second number to compare, A2Z Construction Services prices interior, selective, and residential demo near Costa Mesa.

May I send you our contact information for the next one?`],
['Estimator to estimator','Question for your estimating team',`Hi {{first_name}},

I'm reaching out to general contractors who build private projects around {{city|Orange County}}. A2Z does demolition, from a few interior walls to a full strip-out.

How does your estimating team prefer to receive sub proposals: email, a bid portal, or something else?`],
['Occupied buildings','Selective demo in occupied buildings',`Hi {{first_name}},

Some demo has to happen while the rest of the building stays open. A2Z does selective demolition on private commercial jobs near Costa Mesa, and we price the containment and cleanup along with the removal.

Is anything like that on your schedule this year?`],
['What we remove','What A2Z takes out',`Hi {{first_name}},

Here's what A2Z usually prices for general contractors: non-bearing walls, ceilings, flooring, casework, storefronts, and full interior strip-outs. We work on private jobs near Costa Mesa.

Which of those does {{company}} sub out most often?`],
['Bid list request','Request to join your bid list',`Hi {{first_name}},

Could you point me to the person who manages the subcontractor bid list at {{company}}?

A2Z Construction Services does commercial and residential demolition on private projects around Costa Mesa, and we'd like to receive invitations when demo is in the scope.`],
['Remodels and additions','Demo for remodels and additions',`Hi {{first_name}},

Remodels and additions often need careful removal next to finishes that are staying. A2Z does that kind of selective demolition for contractors within about 30 miles of Costa Mesa.

If you have one coming up, would you send me the demo sheets to price?`],
['Plain and brief','Need a demolition price?',`Hi {{first_name}},

A2Z Construction Services does demolition for private projects in the Costa Mesa area. We price from plans or from a site walk.

If {{company}} has a job that needs demo, reply with the address and scope, and I'll get it to our estimator.`],
]),
...group('Commercial TI demolition introductions','ti',[
['TI demo introduction','TI demolition near Costa Mesa',`Hi {{first_name}},

A2Z Construction Services does tenant improvement demolition: partitions, ceilings, flooring, millwork, and the debris that comes with them.

We work on private commercial spaces around Costa Mesa. Does {{company}} have a TI out to bid right now?`],
['Office suites','Clearing office suites for new tenants',`Hi {{first_name}},

When an office suite changes tenants, the old build-out usually has to go first. We remove partitions, grid ceilings, carpet, and casework so framing can start on a clean floor.

Who should I contact at {{company}} about office TI demo?`],
['Retail strip-outs','Retail interior strip-outs',`Hi {{first_name}},

Our crews strip out retail spaces ahead of new tenants. That includes fixtures, flooring, ceilings, and storefront removal when it's in the scope.

If you have a retail TI within 30 miles or so of Costa Mesa, could we price the demolition?`],
['Restaurant interiors','Restaurant interior demolition',`Hi {{first_name}},

Restaurant conversions tend to have more to remove: tile, walk-ins, hoods, counters, and layers of flooring. A2Z prices that interior demo for contractors on private jobs near Costa Mesa.

Do you have a restaurant TI in design or out to bid?`],
['Back to shell','Taking a suite back to shell',`Hi {{first_name}},

Some leases call for the space to go back to shell condition. A2Z handles interior strip-outs like that, including removal and haul-off.

If a landlord or tenant has asked {{company}} for one, may I look at the scope and send a price?`],
['Work hours question','After-hours TI demolition',`Hi {{first_name}},

Many commercial buildings only allow noisy work at certain hours. If you tell us the building rules up front, we can include them in our demolition price.

Do any of your current TI jobs near Costa Mesa have limits like that?`],
['Medical and dental','Demo for medical and dental TIs',`Hi {{first_name}},

Medical and dental suites have a lot of small rooms, casework, and plumbing walls to take out. A2Z does interior demolition for private TI projects around {{city|Costa Mesa}}.

Would you like a demo number on your next medical or dental build-out?`],
['Warehouse and flex','Office areas inside warehouse space',`Hi {{first_name}},

We price demolition of offices, mezzanines, and restrooms inside warehouse and flex buildings, along with ordinary office TIs. Our work is private commercial, near Costa Mesa.

Is {{company}} bidding any industrial tenant improvements this quarter?`],
['Plans in, price out','Send us your TI demo sheets',`Hi {{first_name}},

If you have a tenant improvement coming up, the demo plan and a few photos are usually enough for us to start pricing.

A2Z covers private commercial jobs within about 30 miles of Costa Mesa. Can you send me the sheets for one you're bidding?`],
['TI contact request','Who runs TI projects at {{company|your company}}?',`Hi {{first_name}},

I'm looking for the project manager or estimator who handles tenant improvements at {{company}}.

A2Z Construction Services does TI demolition around Costa Mesa, and I'd like to introduce us before the next bid instead of on the day it's due. Could you share a name?`],
]),
...group('Residential builder and remodeler introductions','res',[
['Kitchen and bath demo','Kitchen and bath demolition',`Hi {{first_name}},

A2Z does demolition for remodelers: kitchens, bathrooms, flooring, and interior walls. We remove it and haul it away, so your crew can start on the build.

Do you sub out demo on your remodels, or does your own crew handle it?`],
['Whole-house interiors','Whole-house interior demo',`Hi {{first_name}},

For a big remodel, taking the inside of a house down to framing can tie up your crew for days. A2Z does residential interior demolition around Costa Mesa.

If you have a whole-house project coming, could we give you a price for that part?`],
['ADU demolition','Demolition for ADU projects',`Hi {{first_name}},

ADU jobs often start with a garage interior, an old slab, or a shed that has to go. A2Z prices ADU-related demolition for builders near Costa Mesa.

Does {{company}} have an ADU in planning that needs demo work?`],
['Builder introduction','Demolition for home builders',`Hi {{first_name}},

I'm with A2Z Construction Services, a demolition contractor working around Costa Mesa. We take on residential demolition for builders, including partial teardowns and interior removal.

Who at {{company}} should have our information when a house needs demo?`],
['Lived-in homes','Demo while the owners are home',`Hi {{first_name}},

Remodels are harder when the family is still living there. We do selective demolition in occupied homes and plan dust control and daily cleanup as part of the scope.

Would that be useful on any of your upcoming jobs near {{city|Costa Mesa}}?`],
['Garage conversions','Garage conversion demo',`Hi {{first_name}},

Garage conversions usually need the drywall, door, and some concrete out before framing. That's a small scope for us, and we're glad to price small scopes.

If you build these around Costa Mesa, may I send a price on your next one?`],
['Your crew stays on the build','Demo help for remodelers',`Hi {{first_name}},

Some remodelers do their own demo until two jobs land in the same week. A2Z can price just the demolition on one of them.

We work on private homes within about 30 miles of Costa Mesa. Is there a project where you'd want a number?`],
['Saving what stays','Careful demo next to finished work',`Hi {{first_name}},

On a partial remodel, what stays matters as much as what goes. We do selective residential demolition where cabinets, floors, or walls nearby need to be left alone.

Do you have a remodel coming up with that kind of scope?`],
['Multifamily renovation','Unit interiors in multifamily renovations',`Hi {{first_name}},

A2Z does demolition for multifamily renovations: kitchens, baths, flooring, and unit interiors on private properties near Costa Mesa.

If {{company}} is renovating units this year, could I see the scope for one typical unit and price it?`],
['Quick hello to remodelers','Local demo contractor for {{company|remodels}}',`Hi {{first_name}},

I'm contacting remodelers around {{city|Orange County}} to introduce A2Z Construction Services. We do the demolition part of residential jobs and haul off the debris.

What size of project does {{company}} usually take on? That will tell me whether we'd be a fit.`],
]),
...group('Upcoming project and bid inquiries','bid',[
['Anything out to bid','Any projects out to bid?',`Hi {{first_name}},

Does {{company}} have any private projects out to bid that include demolition?

A2Z Construction Services prices interior, selective, and residential demo within about 30 miles of Costa Mesa. If something is open now, please send the plans and the due date.`],
['Next quarter','Demo on your upcoming projects',`Hi {{first_name}},

A2Z Construction Services prices commercial and residential demolition on private work around Costa Mesa. I'd like to know about your projects before the bid week, so our estimator has time for them.

Which of your upcoming projects will need a demo number, and roughly when?`],
['Late in the bid','Still need a demolition number?',`Hi {{first_name}},

If you have a bid due soon and the demolition line is still open, send me the demo sheets and the due date. I'll tell you quickly whether we can price it in time.

Is there one on your desk now?`],
['Awarded jobs','Demo on jobs you have already won',`Hi {{first_name}},

Do you have an awarded project where the demolition hasn't been bought out yet?

A2Z does commercial interior and residential demo on private jobs near Costa Mesa. We can price from your plans and the current schedule.`],
['Budget number','Demolition budget numbers',`Hi {{first_name}},

Early in a project you may only need a budget figure for demolition. If you share the square footage, a few photos, and what has to come out, we can work up a rough number.

Is there a private project near {{city|Costa Mesa}} where that would help?`],
['Bid invitation address','Where to send bid invitations',`Hi {{first_name}},

We'd like to bid demolition on {{company}}'s private projects around Costa Mesa. You can send invitations by replying to this email, and they will reach our estimating team.

Is there a form you need from us before we can be invited?`],
['TI pipeline','Tenant improvements coming up',`Hi {{first_name}},

Are there tenant improvements on your board for the next few months that will need interior demo?

A2Z works on private commercial spaces around Costa Mesa. A project name and a rough start date are enough for me to follow up at the right time.`],
['Rebid or scope gap','When a demo scope changes',`Hi {{first_name}},

Demo scopes change, and sometimes the first number no longer fits. If you have a private job where the demolition needs to be repriced, we can look at the revised plans.

Is anything like that open at {{company}}?`],
['Site walk','Site walks for demo pricing',`Hi {{first_name}},

Some jobs are hard to price from drawings alone. If you have a site walk scheduled for a private project near Costa Mesa, A2Z would like to attend and price the demolition.

When is your next one?`],
['Residential pipeline','Remodels starting soon?',`Hi {{first_name}},

Do you have remodels or ADUs starting in the next couple of months? A2Z prices the demolition on private residential jobs around {{city|Costa Mesa}}.

If you send an address and a short description, our estimator can tell you what else we need.`],
]),
...group('Capabilities and availability introductions','cap',[
['Scope list','Demolition scopes we price',`Hi {{first_name}},

For your files, these are the scopes A2Z Construction Services prices: commercial interior demo, TI demo, selective demo, strip-outs, residential demo, and multifamily renovation demo. We cover about 30 miles around Costa Mesa.

Which of these would {{company}} use?`],
['Small jobs welcome','Small demolition jobs',`Hi {{first_name}},

Small demo jobs can be hard to get priced. A single wall, one bathroom, or a few hundred feet of flooring is still work we'll look at if it's private and near Costa Mesa.

Do you have a small one that needs a number?`],
['Check our schedule','Checking demolition dates',`Hi {{first_name}},

If you're putting together a schedule and need to know whether a demo crew is open for certain dates, ask us. I'll check with our operations team and give you a straight answer.

What dates are you looking at for your next private project?`],
['Interior strip-out','Interior strip-outs near Costa Mesa',`Hi {{first_name}},

A full strip-out takes a space down to structure: walls, ceilings, flooring, fixtures, and whatever the last tenant left. A2Z does this on private commercial buildings around Costa Mesa.

Is there a building on your list that needs it?`],
['Selective demolition','Selective demolition work',`Hi {{first_name}},

Selective demolition means taking out only what's marked and leaving the rest ready for the next trade. We do it in commercial suites, apartments, and homes within about 30 miles of Costa Mesa.

Would you send me a scope so we can price one for you?`],
['How we price','How A2Z prices demolition',`Hi {{first_name}},

Our proposals list what we remove, what we leave, and what we've assumed, so you can compare them with other bids.

A2Z does private commercial and residential demolition around Costa Mesa. Is there a project you'd like to see one of our proposals on?`],
['Property teams','Demolition between tenants',`Hi {{first_name}},

When a tenant moves out, someone has to clear the old build-out. A2Z does interior demolition for private commercial and multifamily properties around {{city|Costa Mesa}}.

Who at {{company}} arranges that work when a space turns over?`],
['Commercial and residential','One demo contractor for both',`Hi {{first_name}},

If {{company}} builds both commercial and residential projects, we can price demolition for either. A2Z works on private jobs, from TI suites to house remodels, near Costa Mesa.

What kind of project do you have coming up first?`],
['Keep our details','Demolition contact for your files',`Hi {{first_name}},

You may not need demolition today. I'd still like you to have a local contact for when you do.

A2Z Construction Services handles interior, selective, and residential demo near Costa Mesa. May I check back with you when your next project gets closer?`],
['Haul-off included','Demo and debris haul-off',`Hi {{first_name}},

A2Z can price demolition and debris haul-off as one scope, so you aren't lining up dumpsters separately. We work on private projects within about 30 miles of Costa Mesa.

Would that help on a job you're planning now?`],
]),
];
