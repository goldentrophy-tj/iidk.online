(function () {
  if (!/(^|\.)iidk\.gay$/.test(location.hostname)) return;
  var link = document.createElement('a');
  link.href = 'https://lgbt.foundation/donate/';
  link.rel = 'noopener';
  var img = document.createElement('img');
  img.src = '/pride.png';
  img.alt = 'Donate to LGBT Foundation';
  img.style.cssText = 'display:block;width:100%;height:auto';
  link.appendChild(img);
  document.body.insertBefore(link, document.body.firstChild);
})();
