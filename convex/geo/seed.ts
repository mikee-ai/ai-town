import { v } from 'convex/values';
import { internal } from '../_generated/api';
import { internalAction, internalMutation } from '../_generated/server';
import hubData from '../../data/geo/hubs.json';
import { buildBaselinePersona, buildHome, buildRichSchedules, classifyArchetype } from './schedules';
import { easternMinute } from './sim';

/**
 * Seeds the Carolinas town from real OpenStreetMap data:
 *   - 15 hubs (the firm's real offices, geocoded)
 *   - the real named places around each office (from Overpass)
 *   - real pedestrian walks between them (from Valhalla)
 *   - 100+ residents per hub, each with a full day built on those real walks
 */

type Place = {
  id: string;
  name: string;
  kind: string;
  label?: string;
  address: string;
  lat: number;
  lng: number;
  osm?: string;
  distanceFromOffice?: number;
};

type Leg = { from: number; to: number; distanceM: number; durationS: number; shape: number[][] };

type HubFile = {
  slug: string;
  name: string;
  city: string;
  state: string;
  street: string;
  postal: string;
  region: string;
  blurb: string;
  lat: number;
  lng: number;
  displayName: string;
  home: { lat: number; lng: number; name: string };
  places: Place[];
  loopIds: string[];
  stops: { name: string; lat: number; lng: number }[];
  legs: (Leg & { from: number; to: number })[];
};

const data = hubData as unknown as { hubs: HubFile[] };

export const AGENTS_PER_HUB = 108;

const FIRST = [
  'Ada','Aiden','Alma','Amara','Anders','Angela','Anika','Arlo','Asher','Aubrey','August','Bea','Beau','Bella','Bennett',
  'Beverly','Blair','Bo','Bonnie','Brady','Briar','Bridget','Brooks','Caleb','Callie','Camille','Carlton','Carmen','Carson',
  'Cecilia','Chandler','Charlene','Chase','Clara','Clay','Colette','Colton','Cora','Curtis','Daisy','Dallas','Damon','Dana',
  'Daphne','Daria','Dawson','Deacon','Delia','Denise','Desmond','Dolores','Dominic','Dora','Dorothy','Drew','Duke','Edie',
  'Edwin','Elena','Eli','Elise','Ellis','Eloise','Emerson','Emilia','Emmett','Enzo','Erica','Esme','Estelle','Etta','Evan',
  'Ezra','Faith','Felix','Fern','Fiona','Flora','Forrest','Frances','Frankie','Gabriel','Geneva','Georgia','Gideon','Ginny',
  'Grady','Grant','Greta','Gus','Hadley','Halle','Hank','Harlan','Harriet','Harvey','Hattie','Hayes','Hazel','Heath','Hollis',
  'Hope','Hugo','Ila','Imogen','Ira','Iris','Isaac','Ivy','Jack','Jada','Jasper','Jean','Jemma','Jesse','Jewel','Joanna',
  'Jodie','Jonah','Josie','Jude','Jules','June','Kade','Kara','Keegan','Keira','Kellan','Kenna','Kira','Knox','Lacey','Landon',
  'Lane','Lark','Laura','Leah','Levi','Lila','Lily','Linden','Lola','Lonnie','Loretta','Luca','Lucia','Lula','Mabel','Maeve',
  'Magnolia','Malcolm','Mara','Marcel','Margot','Maribel','Marion','Marshall','Mason','Matilda','Mavis','Maya','Miles','Millie',
  'Milo','Miriam','Monroe','Nadia','Naomi','Nash','Nell','Nico','Noah','Nora','Novalee','Oakes','Odell','Olive','Opal','Orson',
  'Oscar','Otis','Ottilie','Owen','Palmer','Parker','Pearl','Penny','Percy','Phoebe','Pierce','Piper','Porter','Quinn','Rae',
  'Raleigh','Ramon','Reese','Remy','Rhett','Riley','Rita','Robb','Rosalie','Roscoe','Rowan','Ruby','Rufus','Ruth','Sadie',
  'Sage','Sally','Sam','Sawyer','Scarlett','Selma','Sena','Shane','Shea','Shelby','Silas','Simone','Sol','Sonny','Soren',
  'Stella','Sterling','Sullivan','Sunny','Susannah','Talia','Tanner','Tate','Tessa','Theo','Thea','Tobias','Tucker','Tulia',
  'Vada','Vance','Vera','Vernon','Vida','Vince','Viola','Wade','Walker','Wanda','Warren','Waverly','Wells','Willa','Willow',
  'Winnie','Wyatt','Xander','Yara','Yvonne','Zadie','Zane','Zeke','Zelda','Zoe',
];

const LAST = [
  'Abbott','Abernathy','Ackerman','Adkins','Aldridge','Alexander','Allison','Alston','Anders','Andrews','Armstrong','Arnold',
  'Ashby','Atkins','Ayers','Bailey','Baird','Baker','Baldwin','Ballard','Banks','Barber','Barker','Barnes','Barnett','Barr',
  'Barrett','Barton','Bass','Bates','Baxter','Beal','Beard','Beasley','Beaumont','Bell','Bender','Bennett','Benson','Benton',
  'Bergman','Bernard','Berry','Best','Bishop','Black','Blackburn','Blackwell','Blair','Blake','Bland','Blankenship','Bledsoe',
  'Bond','Boone','Booth','Bostic','Bourne','Bowen','Bowers','Bowles','Bowman','Boyd','Boyer','Boyle','Braddock','Bradford',
  'Bradley','Brady','Branch','Brandon','Brantley','Braxton','Brennan','Brewer','Bridges','Briggs','Britt','Brooks','Broughton',
  'Brown','Browning','Bruce','Bryan','Bryant','Buchanan','Buckley','Bullock','Bumgarner','Burch','Burgess','Burke','Burnett',
  'Burnette','Burns','Burris','Burton','Bush','Butler','Byers','Byrd','Caldwell','Calhoun','Callahan','Calloway','Cameron',
  'Camp','Campbell','Cannon','Cantrell','Capps','Carlisle','Carlson','Carlyle','Carpenter','Carr','Carroll','Carson','Carter',
  'Cartwright','Carver','Casey','Cash','Cassidy','Castle','Cates','Caudill','Chambers','Chandler','Chaney','Chapman','Chappell',
  'Charlton','Chase','Cherry','Chestnut','Childers','Childress','Chilton','Christian','Church','Clanton','Clark','Clarke',
  'Clayton','Cleary','Clemens','Cleveland','Clifton','Cline','Cobb','Cochran','Coffey','Coker','Colbert','Cole','Coleman',
  'Collier','Collins','Colvin','Combs','Compton','Conley','Conner','Connolly','Conrad','Cook','Cooke','Cooley','Coon','Cooper',
  'Copeland','Corbett','Corbin','Corley','Cornett','Coulter','Courtney','Covington','Cowan','Cox','Crabtree','Craig','Crane',
  'Crawford','Creed','Crenshaw','Crews','Crocker','Croft','Cromwell','Crosby','Cross','Crouch','Crowder','Crowe','Culpepper',
  'Cummings','Cunningham','Currie','Curry','Dalton','Dancy','Daniel','Daniels','Darden','Davenport','Davidson','Davies',
  'Davis','Dawkins','Dawson','Day','Dean','Deaton','Decker','Dedmon','Deese','Delaney','Dellinger','Dennis','Dent','Denton',
  'Devers','Dial','Dickens','Dickerson','Dickinson','Dickson','Dillard','Dillon','Dixon','Dodd','Dodson','Dolan','Donahue',
  'Donnelly','Donovan','Dorsey','Dotson','Doughty','Douglas','Dowd','Downey','Drake','Draper','Drew','Dryden','Dudley','Duff',
  'Duffy','Duke','Duncan','Dunlap','Dunn','Dunne','Dupree','Durham','Duvall','Dyer','Eaker','Earle','Early','Easley','East',
  'Eaton','Eckert','Eddy','Edgar','Edge','Edmonds','Edwards','Egan','Eldridge','Eller','Elliot','Elliott','Ellis','Ellison',
  'Elmore','Emerson','Emery','England','English','Ennis','Epps','Erwin','Estep','Estes','Eubanks','Evans','Everett','Ewing',
  'Fairchild','Fairley','Faison','Falk','Fannin','Farley','Farmer','Farr','Farrell','Faulkner','Fay','Feldman','Fennell',
  'Ferguson','Fernandez','Fields','Finch','Finley','Finn','Fischer','Fisher','Fitzgerald','Flanagan','Fleming','Fletcher',
  'Flint','Flood','Flowers','Floyd','Flynn','Fogle','Foley','Forbes','Ford','Foreman','Forrest','Forrester','Forsyth',
  'Fortner','Foster','Fountain','Fowler','Fox','Francis','Frank','Franklin','Frazier','Frederick','Freeman','French','Frey',
  'Frost','Fry','Frye','Fulcher','Fuller','Fulton','Gaines','Gallagher','Galloway','Gamble','Gantt','Gardner','Garner',
  'Garrett','Garrison','Garvey','Gaston','Gates','Gay','Gentry','George','Gerald','Gibbs','Gibson','Giles','Gill','Gilliam',
  'Gilmore','Glover','Goodman','Goodwin','Gordon','Gore','Goss','Gould','Grady','Graham','Grant','Graves','Gray','Greaves',
  'Green','Greene','Greer','Gregory','Griffin','Griffith','Grimes','Grimm','Gross','Groves','Guinn','Gunter','Guthrie','Guy',
  'Hackett','Hadley','Hagen','Haggerty','Hailey','Haines','Hale','Haley','Hall','Halsey','Hamilton','Hamlin','Hammond',
  'Hampton','Hanley','Hanna','Hannah','Hansen','Harbin','Harden','Hardin','Harding','Hardison','Hardy','Hargrove','Harkins',
  'Harlan','Harmon','Harper','Harrell','Harrington','Harris','Harrison','Hart','Hartley','Hartman','Harvey','Hatcher','Hatfield',
  'Hawkins','Hayden','Hayes','Haynes','Hays','Haywood','Head','Heath','Hedgepeth','Helms','Hemphill','Henderson','Hendricks',
  'Hendrix','Henry','Henson','Herbert','Herman','Hernandez','Herndon','Herring','Hester','Hewitt','Hickman','Hicks','Higgins',
  'Hill','Hilliard','Hilton','Hines','Hinkle','Hinson','Hinton','Hobbs','Hodge','Hodges','Hoffman','Hogan','Holbrook','Holcomb',
  'Holden','Holder','Holland','Holley','Holliday','Hollis','Holloway','Holmes','Holt','Honeycutt','Hood','Hooker','Hooper',
  'Hoover','Hope','Hopkins','Horne','Horner','Horton','House','Houston','Howard','Howe','Howell','Hubbard','Huber','Huddleston',
  'Hudson','Huff','Huffman','Huggins','Hughes','Hull','Humphrey','Humphries','Hunt','Hunter','Hurley','Hurst','Hutchins',
  'Hutchinson','Hyatt','Ingram','Irby','Irons','Irvin','Irving','Irwin','Isbell','Ivey','Jackson','James','Jamison','Jarrell',
  'Jarrett','Jeffers','Jefferson','Jeffries','Jenkins','Jennings','Jernigan','Jeter','Jobe','Johns','Johnson','Johnston',
  'Jolly','Jones','Jordan','Joslin','Joyce','Joyner','Justice','Kearney','Keaton','Keefe','Keegan','Keel','Keen','Keenan',
  'Keith','Keller','Kelley','Kellogg','Kelly','Kemp','Kendall','Kendrick','Kennedy','Kenney','Kensington','Kern','Kerr',
  'Kessler','Key','Kidd','Kilgore','Killian','Kimball','Kimbrell','Kinard','Kincaid','King','Kingsley','Kinney','Kirby','Kirk',
  'Kirkland','Kirkpatrick','Kissinger','Kistler','Knight','Knowles','Knox','Koon','Kramer','Krause','Krebs','Kuhn','Kyle',
  'Lacy','Ladd','Lafferty','Lake','Lamb','Lambert','Lamm','Lancaster','Land','Landers','Landis','Lane','Lang','Langdon',
  'Langford','Langley','Lanier','Lantz','Larkin','Larsen','Larson','Lassiter','Latham','Lathrop','Latta','Lauder','Laughlin',
  'Law','Lawrence','Lawson','Leach','Leak','Lear','Ledbetter','Ledford','Lee','Leigh','Lemmons','Leonard','Leslie','Lester',
  'Levine','Lewis','Liles','Lilly','Lincoln','Lindsey','Lipscomb','Little','Lively','Livingston','Lloyd','Lockhart','Locklear',
  'Loftin','Lofton','Logan','Lombard','Long','Looney','Lopez','Love','Lovelace','Lowe','Lowery','Lowry','Lucas','Ludwig',
  'Lumpkin','Lunsford','Lusk','Lutz','Lyons','Mabe','MacDonald','Mack','Mackey','Madden','Maddox','Madison','Magee','Maguire',
  'Mahoney','Main','Major','Mallory','Malone','Mangum','Manley','Mann','Manning','Mansfield','Marsh','Marshall','Martin',
  'Mason','Massey','Masterson','Matheny','Mathews','Mathis','Matlock','Matthews','Mattingly','Mauldin','Maxwell','May','Mayer',
  'Mayes','Maynard','Mays','McAdams','McAllister','McBride','McCain','McCann','McCarter','McCartney','McCarty','McClain',
  'McClellan','McClendon','McCloud','McClure','McCollum','McComb','McConnell','McCord','McCormick','McCoy','McCracken',
  'McCrary','McCullough','McCurdy','McDaniel','McDonald','McDowell','McDuffie','McElroy','McFadden','McFarland','McGahee',
  'McGee','McGill','McGinnis','McGovern','McGowan','McGrath','McGraw','McGregor','McGuire','McHenry','McIntosh','McIntyre',
  'McKay','McKee','McKenna','McKenzie','McKinley','McKinney','McKnight','McLain','McLaughlin','McLean','McLemore','McLeod',
  'McMahon','McManus','McMaster','McMillan','McMurray','McNair','McNally','McNamara','McNeil','McNeill','McPherson','McQueen',
  'McRae','McSwain','McWilliams','Meadows','Medlin','Medlock','Meeks','Melton','Mercer','Meredith','Merrell','Merritt','Messer',
  'Metcalf','Metts','Meyers','Middleton','Milburn','Miles','Miller','Mills','Milner','Minor','Minton','Mitchell','Mixon',
  'Mobley','Mock','Moffett','Monk','Monroe','Montgomery','Moody','Moon','Mooney','Moore','Morehead','Moreland','Moreno','Morgan',
  'Morris','Morrison','Morrow','Morse','Morton','Mosby','Moseley','Mosley','Moss','Moulton','Mount','Moye','Moyer','Mueller',
  'Mull','Mullen','Mulligan','Mullins','Munn','Munoz','Murdoch','Murdock','Murphy','Murray','Muse','Musselman','Myers','Myrick',
  'Nance','Napier','Nash','Neal','Neely','Nelson','Nesbitt','Nettles','Neville','Newberry','Newell','Newkirk','Newman','Newton',
  'Nicholas','Nichols','Nicholson','Nickerson','Nixon','Nobles','Noel','Nolan','Noles','Norman','Norris','North','Norton',
  'Norwood','Nowell','Nunn','Nunnally','Oakley','Oaks','Oates','Odom','Ogle','Oldham','Oliver','Ollis','Olsen','Olson','O\'Neal',
  'Orr','Ortega','Osborne','Osburn','Osteen','Otis','Ott','Outlaw','Overby','Overman','Overstreet','Owen','Owens','Pace','Pack',
  'Padgett','Page','Paige','Painter','Palmer','Pardue','Parham','Paris','Parish','Park','Parker','Parks','Parlier','Parnell',
  'Parr','Parris','Parrish','Parsons','Patrick','Patterson','Patton','Paul','Payne','Pearce','Pearson','Peele','Pell','Pence',
  'Pendleton','Penland','Penn','Pennington','Perkins','Perry','Peterson','Petty','Phelps','Phillips','Pickens','Pickett',
  'Pierce','Pierson','Pike','Pilcher','Pinkerton','Pinkston','Pittman','Pitts','Plemmons','Plumley','Poe','Pogue','Poole','Pope',
  'Porter','Poston','Potter','Potts','Powell','Power','Powers','Pratt','Prescott','Presley','Preston','Price','Pridgen','Prince',
  'Pritchard','Pruett','Pruitt','Pryor','Puckett','Purcell','Purdue','Purvis','Putnam','Queen','Quick','Quinn','Ragland','Rainey',
  'Raley','Ralston','Ramsey','Randall','Randolph','Rankin','Ransom','Ratcliff','Ratliff','Rawls','Ray','Raymond','Reagan',
  'Reaves','Redd','Redding','Redmond','Reece','Reed','Reeder','Reep','Reese','Reeves','Reid','Reilly','Rembert','Renfro',
  'Revels','Reynolds','Rhodes','Rice','Rich','Richards','Richardson','Richmond','Richter','Riddle','Rider','Rigby','Riggs',
  'Riley','Rimmer','Ringo','Ritch','Ritchie','Ritter','Rivers','Roach','Robbins','Roberson','Roberts','Robertson','Robinson',
  'Robison','Roby','Rockwell','Rodgers','Rodriguez','Roe','Rogers','Roland','Rollins','Roper','Rose','Roseman','Ross','Rosser',
  'Rouse','Rowan','Rowe','Rowell','Rowland','Roy','Royal','Rucker','Rudd','Rudolph','Ruffin','Rushing','Russell','Rustin',
  'Ruth','Rutledge','Sadler','Sain','Salter','Sampson','Sams','Sanchez','Sanders','Sanderson','Sands','Sargent','Saunders',
  'Savage','Sawyer','Scales','Scarborough','Schaefer','Schmidt','Schneider','Schroeder','Schultz','Schwartz','Scott','Scruggs',
  'Seabolt','Seals','Seaman','Sears','Seaton','Seaver','Segars','Self','Sellers','Sessions','Settle','Sexton','Shackelford',
  'Shaffer','Shanks','Shannon','Sharpe','Shaw','Shea','Shealy','Shearer','Sheffield','Shelby','Sheldon','Shelton','Shepard',
  'Shepherd','Sheridan','Sherrill','Sherwood','Shields','Shinn','Shipley','Shipman','Shipp','Shirley','Shivers','Shoemaker',
  'Shook','Shore','Short','Shoup','Shuler','Shultz','Shuman','Sides','Sikes','Silver','Simmons','Simms','Simons','Simpson',
  'Sims','Sinclair','Singleton','Sisk','Sizemore','Skinner','Slade','Slater','Slaughter','Sledge','Sloan','Slocum','Small',
  'Smiley','Smith','Sneed','Snell','Snipes','Snow','Snyder','Soles','Somers','Sorrell','Sossamon','Sowell','Spain','Spann',
  'Sparks','Spears','Speck','Spence','Spencer','Spicer','Spivey','Spratt','Springer','Sprouse','Stacey','Stacy','Stafford',
  'Stallings','Stamps','Stanford','Stanley','Stanton','Stark','Starnes','Staton','Steele','Stegall','Stephens','Stephenson',
  'Stepp','Sterling','Stevens','Stevenson','Stewart','Stiles','Still','Stinson','Stokes','Stone','Stout','Stovall','Stover',
  'Street','Strickland','Stringer','Stroud','Stroup','Stuart','Stubbs','Stuckey','Studdard','Suddeth','Suggs','Sullivan',
  'Summers','Sumner','Sutton','Swain','Swan','Swann','Swanson','Swartz','Sweat','Sweeney','Swift','Sykes','Talbert','Talley',
  'Tanner','Tate','Tatum','Taylor','Teague','Teal','Temple','Templeton','Terrell','Terry','Thacker','Thigpen','Thomas',
  'Thompson','Thornburg','Thorne','Thornton','Thrasher','Tillman','Timmons','Tindall','Tipton','Tisdale','Tobias','Todd',
  'Tolar','Tolbert','Tomlinson','Toney','Toole','Toomey','Torrence','Totherow','Tower','Townsend','Tracy','Trantham','Trapp',
  'Travis','Trent','Trevathan','Tripp','Trotter','Troutman','Truitt','Tucker','Tuggle','Tull','Tully','Turley','Turnage',
  'Turner','Turpin','Tuttle','Tyler','Tyson','Underwood','Upchurch','Upton','Usher','Vail','Valentine','Vance','Vann','Vaughan',
  'Vaughn','Veal','Venable','Vernon','Vickers','Vincent','Vines','Vinson','Waddell','Wade','Waggoner','Wagner','Wainwright',
  'Wait','Wakefield','Walden','Waldron','Walker','Wall','Wallace','Waller','Walling','Wallis','Walsh','Walter','Walters',
  'Walton','Ward','Warden','Ware','Warren','Washburn','Washington','Waters','Watkins','Watson','Watt','Watts','Waugh','Way',
  'Weathers','Weaver','Webb','Weber','Webster','Weeks','Weems','Weir','Welch','Weller','Wellman','Wells','Welsh','Werner',
  'Wesley','West','Westbrook','Westmoreland','Whalen','Whaley','Wheatley','Wheeler','Whitaker','White','Whitehead','Whitehurst',
  'Whitfield','Whitley','Whitlock','Whitman','Whitmire','Whitney','Whitson','Whitted','Wiggins','Wilbanks','Wilcox','Wilder',
  'Wiley','Wilhelm','Wilkerson','Wilkins','Wilkinson','Willard','Willett','Willey','Williams','Williamson','Williford','Willingham',
  'Willis','Wills','Wilson','Wimberly','Winchester','Windsor','Winebarger','Wingate','Winkler','Winn','Winslow','Winston',
  'Winters','Wise','Withers','Witt','Wolfe','Womack','Womble','Wood','Woodall','Woodard','Woodbury','Woodcock','Woodruff',
  'Woods','Woodson','Woodward','Woody','Wooten','Wooton','Word','Workman','Worley','Worrell','Wren','Wright','Wyatt','Wynn',
  'Yancey','Yarborough','Yates','Yearwood','York','Young','Zimmerman',
];

const TRAITS = [
  'quietly observant', 'endlessly curious', 'dry sense of humor', 'warm and disarming', 'stubbornly optimistic',
  'a little superstitious', 'always early', 'chronically late', 'a good listener', 'quick to laugh',
  'fiercely loyal', 'shamelessly nostalgic', 'practical to a fault', 'a talker', 'an early riser',
  'a night owl', 'particular about coffee', 'a weekend gardener', 'a hobby historian', 'game for anything',
  'happier outside', 'a collector of small facts', 'unhurried', 'restless', 'generous with advice',
];

const HOBBIES = [
  'restoring an old bicycle', 'keeping bees', 'fly fishing the local creeks', 'running the greenway before work',
  'tending a tomato patch', 'reading history', 'playing in a Tuesday-night bluegrass jam', 'shooting film photography',
  'learning the guitar', 'volunteering at the food bank', 'watching the birds at the park', 'brewing small batches of beer',
  'coaching a youth soccer team', 'painting watercolors of the skyline', 'collecting vinyl from local shops',
  'kayaking on the weekends', 'baking sourdough', 'fixing up a porch swing', 'walking a very opinionated dog',
  'following the local baseball team',
];

const COLORS = [
  '#e07a5f', '#3d405b', '#81b29a', '#f2cc8f', '#5b8e7d', '#bc4749', '#6d597a', '#355070',
  '#b56576', '#2a9d8f', '#e76f51', '#457b9d', '#8d6e63', '#7d8cc4', '#c08552', '#4f6d7a',
];

const PROFESSIONAL_ROLES = [
  'attorney', 'paralegal', 'legal assistant', 'practice manager', 'front desk lead', 'bookkeeper',
  'client coordinator', 'case investigator', 'associate attorney', 'billing specialist',
];

const COMMUNITY_ROLES = [
  'realtor', 'nurse', 'electrician', 'landscaper', 'retired teacher', 'graduate student',
  'freelance designer', 'insurance adjuster', 'mail carrier', 'general contractor',
  'physical therapist', 'bank teller', 'software engineer', 'yoga instructor', 'dog walker',
  'photographer', 'musician', 'pharmacist', 'accountant', 'plumber', 'vet tech',
  'school bus driver', 'city planner', 'barber', 'librarian', 'personal trainer',
  'high school teacher', 'small business owner', 'nonprofit director', 'server', 'line cook',
];

function hash(n: number) {
  let x = Math.sin(n * 12.9898) * 43758.5453;
  x -= Math.floor(x);
  return x;
}

function pick<T>(arr: T[], seed: number): T {
  return arr[Math.floor(hash(seed) * arr.length) % arr.length];
}

const ROLES_BY_KIND: Record<string, string[]> = {
  market: ['produce manager', 'shopkeeper'],
  grocery: ['produce manager', 'shopkeeper'],
  shop: ['shopkeeper'],
  bookstore: ['bookseller'],
};

function roleFor(hub: HubFile, i: number): { role: string; workplace: string; officeWorker: boolean } {
  const h = hash(i * 3.7 + hub.slug.length);
  const officeWorker = h < 0.42;
  if (officeWorker) {
    return {
      role: pick(PROFESSIONAL_ROLES, i * 1.7 + 3),
      workplace: hub.name,
      officeWorker: true,
    };
  }
  // Otherwise their job is tied to a real place in this hub.
  const byKind = (kind: string) => hub.places.filter((p) => p.kind === kind);
  const pools: { kinds: string[]; roles: string[] }[] = [
    { kinds: ['cafe', 'bakery'], roles: ['barista', 'baker', 'pastry cook', 'café manager'] },
    { kinds: ['restaurant'], roles: ['line cook', 'server', 'host', 'chef de partie', 'sous chef'] },
    { kinds: ['bar'], roles: ['bartender', 'bar manager', 'cocktail server'] },
    { kinds: ['park'], roles: ['groundskeeper', 'park naturalist', 'trail steward'] },
    { kinds: ['library'], roles: ['librarian', 'archivist', 'children’s librarian'] },
    { kinds: ['gym'], roles: ['trainer', 'front desk lead', 'yoga teacher'] },
    { kinds: ['market', 'grocery', 'shop', 'bookstore'], roles: ['shopkeeper', 'produce manager', 'bookseller'] },
    { kinds: ['museum', 'culture'], roles: ['curator', 'gallery attendant', 'events coordinator'] },
    { kinds: ['school'], roles: ['teacher', 'counselor', 'coach'] },
    { kinds: ['church'], roles: ['organist', 'youth director'] },
    { kinds: ['hotel'], roles: ['concierge', 'front desk manager'] },
    { kinds: ['health'], roles: ['pharmacist', 'nurse'] },
    { kinds: ['community'], roles: ['program coordinator'] },
  ];
  const usable = pools.filter((p) => p.kinds.some((k) => byKind(k).length));
  if (usable.length) {
    const pool = pick(usable, i * 2.3 + 1);
    const kind = pick(pool.kinds.filter((k) => byKind(k).length), i * 4.1 + 2);
    const place = pick(byKind(kind), i * 5.9 + 4);
    const role = pick(ROLES_BY_KIND[kind] ?? pool.roles, i * 6.1 + 5);
    return { role: `${role} at ${place.name}`, workplace: place.name, officeWorker: false };
  }
  return { role: pick(COMMUNITY_ROLES, i * 7.3 + 6), workplace: hub.city, officeWorker: false };
}

function bioFor(hub: HubFile, name: string, age: number, role: string, workplace: string, i: number) {
  const trait = pick(TRAITS, i * 2.9 + 11);
  const hobby = pick(HOBBIES, i * 8.3 + 13);
  const hangouts = hub.places.filter(
    (p) => !['office', 'health', 'grocery', 'shop'].includes(p.kind),
  );
  const spot = pick(hangouts.length ? hangouts : hub.places, i * 9.1 + 17) ?? hub.places[0];
  const opener = pick(
    [
      `${name} is ${age} and has lived around ${hub.city} long enough to know the shortcuts.`,
      `${name}, ${age}, came to ${hub.city} for a job and stayed for the mornings.`,
      `${name} is ${age} and grew up a few streets over in ${hub.name}.`,
      `${name} moved to ${hub.name} at ${age} and never found a reason to leave.`,
    ],
    i * 1.3 + 19,
  );
  // `role` already names the workplace for place-based jobs (“barista at X”).
  const first = name.split(' ')[0];
  const work = role.includes(' at ')
    ? `By day ${first} is a ${role}.`
    : `By day ${first} is a ${role} around ${workplace}.`;
  const life = `They are ${trait}, spend their spare hours ${hobby}, and can usually be found near ${spot.name} on a slow afternoon.`;
  const local = `Ask them about ${hub.region} and you will get an opinion, a recommendation, and at least one story about the weather.`;
  let bio = `${opener} ${work} ${life} ${local}`;
  while (bio.length < 160) bio += ` ${local}`;
  return bio;
}

export const clearSeed = internalMutation({
  args: {},
  handler: async (ctx) => {
    const chats = await ctx.db.query('geoChats').collect();
    for (const row of chats) await ctx.db.delete(row._id);
    const residents = await ctx.db.query('townsfolk').collect();
    for (const row of residents) await ctx.db.delete(row._id);
    const hubs = await ctx.db.query('hubs').collect();
    for (const row of hubs) await ctx.db.delete(row._id);
    const sims = await ctx.db.query('sim').collect();
    for (const s of sims) await ctx.db.delete(s._id);
  },
});

/** Drop generated transcripts (used when the town moves onto a new clock). */
export const clearChats = internalMutation({
  args: {},
  handler: async (ctx) => {
    const chats = await ctx.db.query('geoChats').collect();
    for (const row of chats) await ctx.db.delete(row._id);
    return { deleted: chats.length };
  },
});

/** Mark every stuck pending conversation as failed so the queue can restart. */
export const abandonPending = internalMutation({
  args: {},
  handler: async (ctx) => {
    const chats = await ctx.db.query('geoChats').collect();
    let abandoned = 0;
    for (const chat of chats) {
      if (chat.status !== 'pending') continue;
      await ctx.db.patch(chat._id, { status: 'error', error: chat.error ?? 'abandoned' });
      abandoned += 1;
    }
    return { abandoned };
  },
});

/** Remove one generated transcript (used to clean up harness probes). */
export const dropChat = internalMutation({
  args: { chatId: v.id('geoChats') },
  handler: async (ctx, args) => {
    const doc = await ctx.db.get(args.chatId);
    if (!doc) return false;
    await ctx.db.delete(args.chatId);
    return true;
  },
});

export const seedHub = internalMutation({
  args: { slug: v.string() },
  handler: async (ctx, args) => {
    const hub = data.hubs.find((h) => h.slug === args.slug);
    if (!hub) throw new Error(`unknown hub ${args.slug}`);
    const existing = await ctx.db
      .query('hubs')
      .withIndex('slug', (q) => q.eq('slug', hub.slug))
      .unique();
    const order = data.hubs.findIndex((h) => h.slug === hub.slug);
    const loopMeters = hub.legs.reduce((sum, l) => sum + l.distanceM, 0);
    const doc = {
      slug: hub.slug,
      order,
      name: hub.name,
      city: hub.city,
      state: hub.state,
      region: hub.region,
      street: hub.street,
      postal: hub.postal,
      address: `${hub.street}, ${hub.city}, ${hub.state} ${hub.postal}`,
      lat: hub.lat,
      lng: hub.lng,
      blurb: hub.blurb,
      displayName: hub.displayName,
      home: hub.home,
      places: hub.places,
      stops: hub.stops,
      legs: hub.legs.map(({ from, to, distanceM, durationS, shape }) => ({
        from,
        to,
        distanceM,
        durationS,
        shape,
      })),
      agentCount: AGENTS_PER_HUB,
      loopMeters,
    };
    if (existing) {
      await ctx.db.replace(existing._id, doc);
      return existing._id;
    }
    return await ctx.db.insert('hubs', doc);
  },
});

function slugSeed(slug: string) {
  let s = 0;
  for (let i = 0; i < slug.length; i++) s += slug.charCodeAt(i) * (i + 17);
  return s;
}

export const seedTownsfolk = internalMutation({
  args: { slug: v.string(), count: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const hub = data.hubs.find((h) => h.slug === args.slug);
    if (!hub) throw new Error(`unknown hub ${args.slug}`);
    const order = data.hubs.findIndex((h) => h.slug === hub.slug);
    const seedBase = slugSeed(hub.slug);
    const count = args.count ?? AGENTS_PER_HUB;
    const existing = await ctx.db
      .query('townsfolk')
      .withIndex('hub', (q) => q.eq('hubSlug', hub.slug))
      .collect();
    for (const row of existing) await ctx.db.delete(row._id);
    let inserted = 0;
    for (let i = 0; i < count; i++) {
      const name = `${pick(FIRST, i * 0.717 + seedBase)} ${pick(LAST, i * 1.913 + seedBase * 2)}`;
      const age = 22 + Math.floor(hash(i * 4.7 + hub.slug.length) * 52);
      const { role, workplace } = roleFor(hub, i);
      const traits = [pick(TRAITS, i * 3.1), pick(TRAITS, i * 5.7 + 2), pick(TRAITS, i * 9.3 + 7)];
      const archetype = classifyArchetype(role, traits, i);
      const home = buildHome(hub, i);
      const sched = buildRichSchedules(hub, i, archetype, role, workplace, home.homeName);
      const bio = bioFor(hub, name, age, role, workplace, i);
      const baseP = buildBaselinePersona({
        idx: i,
        name,
        age,
        role,
        workplace,
        bio,
        traits,
        hubName: hub.name,
        city: hub.city,
        state: hub.state,
        region: hub.region,
        homeName: home.homeName,
        favoritePlaceName: sched.favoritePlace.name,
        archetype,
      });
      await ctx.db.insert('townsfolk', {
        hubSlug: hub.slug,
        hubName: hub.name,
        idx: i,
        channelNumber: order * AGENTS_PER_HUB + i + 1,
        name,
        age,
        role,
        workplace,
        bio,
        traits,
        color: COLORS[Math.floor(hash(i * 2.2 + hub.slug.length) * COLORS.length) % COLORS.length],
        avatar: name
          .split(' ')
          .map((w) => w[0])
          .join(''),
        day: sched.day,
        weekendDay: sched.weekendDay,
        homeName: home.homeName,
        homeLat: home.homeLat,
        homeLng: home.homeLng,
        householdNote: home.householdNote,
        archetype,
        showTitle: baseP.showTitle,
        currentGoal: baseP.currentGoal,
        favoritePlaceId: sched.favoritePlace.id,
        favoritePlaceName: sched.favoritePlace.name,
        persona: baseP.persona,
        createdAt: Date.now(),
      });
      inserted++;
    }
    return inserted;
  },
});

export const seedSim = internalMutation({
  args: {},
  handler: async (ctx) => {
    const existing = await ctx.db.query('sim').withIndex('key', (q) => q.eq('key', 'main')).unique();
    const anchorMinute = easternMinute();
    const anchorReal = Date.now();
    // A freshly seeded town runs on the real Eastern wall clock (see geo/sim:isRealtimeDoc).
    if (existing) {
      await ctx.db.patch(existing._id, {
        mode: 'realtime',
        anchorReal,
        anchorMinute,
        speed: 1,
        paused: false,
      });
      return existing._id;
    }
    return await ctx.db.insert('sim', {
      key: 'main',
      mode: 'realtime',
      anchorReal,
      anchorMinute,
      speed: 1,
      paused: false,
    });
  },
});

/** One-shot: seed every hub, its residents, and the town clock. */
export const seedAll = internalAction({
  args: {},
  handler: async (ctx): Promise<{ hubs: number; residents: number }> => {
    await ctx.runMutation(internal.geo.seed.clearSeed, {});
    let residents = 0;
    for (const hub of data.hubs) {
      await ctx.runMutation(internal.geo.seed.seedHub, { slug: hub.slug });
      const n: number = await ctx.runMutation(internal.geo.seed.seedTownsfolk, { slug: hub.slug });
      residents += n;
    }
    await ctx.runMutation(internal.geo.seed.seedSim, {});
    await ctx.runAction(internal.geo.life.migrateAll, {});
    return { hubs: data.hubs.length, residents };
  },
});
