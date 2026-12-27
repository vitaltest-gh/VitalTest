(function () {
  var ITEMS = [
    { id: 1, name: "Canvas Running Shoes", category: "Footwear", price: 1499 },
    { id: 2, name: "Trail Running Shoes", category: "Footwear", price: 2299 },
    { id: 3, name: "Lightweight Walking Shoes", category: "Footwear", price: 1199 },
    { id: 4, name: "Everyday Cotton Kurta", category: "Apparel", price: 799 },
    { id: 5, name: "Breathable Linen Shirt", category: "Apparel", price: 1299 },
    { id: 6, name: "Denim Utility Jacket", category: "Apparel", price: 1999 },
    { id: 7, name: "Insulated Steel Bottle", category: "Home", price: 549 },
    { id: 8, name: "Ceramic Coffee Mug Set", category: "Home", price: 699 },
    { id: 9, name: "Compact Study Lamp", category: "Home", price: 999 },
    { id: 10, name: "Cotton Bath Towel", category: "Home", price: 399 },
    { id: 11, name: "Canvas Tote Bag", category: "Bags", price: 449 },
    { id: 12, name: "Commuter Laptop Backpack", category: "Bags", price: 1799 },
    { id: 13, name: "Foldable Travel Duffel", category: "Bags", price: 1299 },
    { id: 14, name: "Minimalist Leather Wallet", category: "Accessories", price: 649 },
    { id: 15, name: "Polarized Sunglasses", category: "Accessories", price: 899 },
    { id: 16, name: "Braided USB-C Cable", category: "Electronics", price: 299 },
    { id: 17, name: "Fast Wall Charger 33W", category: "Electronics", price: 899 },
    { id: 18, name: "Wireless Earbuds Case", category: "Electronics", price: 1599 },
    { id: 19, name: "Portable Phone Stand", category: "Electronics", price: 349 },
    { id: 20, name: "Compact Power Bank 10K", category: "Electronics", price: 1249 },
    { id: 21, name: "Stainless Lunch Box", category: "Kitchen", price: 599 },
    { id: 22, name: "Cast Iron Skillet", category: "Kitchen", price: 1499 },
    { id: 23, name: "Borosilicate Storage Jar", category: "Kitchen", price: 499 },
    { id: 24, name: "Filter Coffee Maker", category: "Kitchen", price: 799 },
    { id: 25, name: "Classic Sports Cap", category: "Accessories", price: 349 },
    { id: 26, name: "Microfiber Gym Towel", category: "Fitness", price: 299 },
    { id: 27, name: "Grip Yoga Mat 6mm", category: "Fitness", price: 899 },
    { id: 28, name: "Resistance Band Set", category: "Fitness", price: 499 },
    { id: 29, name: "Hardcover Dot Notebook", category: "Stationery", price: 349 },
    { id: 30, name: "Gel Pen Pack (10)", category: "Stationery", price: 199 }
  ];

  var count = 0;
  var searchInput = document.getElementById("search");
  var searchForm = document.getElementById("search-form");
  var resultCount = document.getElementById("result-count");
  var catalog = document.getElementById("catalog");
  var cartStatus = document.getElementById("cart-status");
  if (!searchInput || !searchForm || !resultCount || !catalog || !cartStatus) return;

  function renderCatalog(query) {
    var q = (query || "").trim().toLowerCase();
    var filtered = q
      ? ITEMS.filter(function (item) {
          return (
            item.name.toLowerCase().indexOf(q) !== -1 ||
            item.category.toLowerCase().indexOf(q) !== -1
          );
        })
      : ITEMS;

    catalog.textContent = "";
    for (var i = 0; i < filtered.length; i++) {
      var item = filtered[i];
      var li = document.createElement("li");
      li.className = "product-card";
      li.setAttribute("data-item-id", String(item.id));

      var title = document.createElement("h3");
      title.className = "product-title";
      title.textContent = item.name;

      var meta = document.createElement("div");
      meta.className = "product-meta";
      meta.textContent = item.category + " · INR " + item.price;

      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "add-to-cart";
      btn.setAttribute("data-item-id", String(item.id));
      btn.textContent = "Add to cart";

      li.appendChild(title);
      li.appendChild(meta);
      li.appendChild(btn);
      catalog.appendChild(li);
    }

    resultCount.textContent =
      filtered.length + " item" + (filtered.length === 1 ? "" : "s");
  }

  searchForm.addEventListener("submit", function (event) {
    event.preventDefault();
    renderCatalog(searchInput.value);
  });

  catalog.addEventListener("click", function (event) {
    var target = event.target;
    if (!target || !target.classList || !target.classList.contains("add-to-cart")) {
      return;
    }
    count += 1;
    cartStatus.textContent = "Cart: " + count + " item(s)";
    target.textContent = "Added";
  });

  renderCatalog("");
})();
